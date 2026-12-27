package com.dsharnessmobile.shell

/** Per-Activity observation; the socket reads one immutable snapshot, the UI thread alone writes it. */
internal class LegacyWebDocumentPresence {
  private enum class Phase { AWAITING_START, HISTORY, LOADING, COMMITTED }
  private data class Frame(val phase: Phase, val presented: Boolean, val token: Any = Any(), val history: LegacyBackProof? = null)
  @Volatile private var frame = Frame(Phase.AWAITING_START, false)

  var presented: Boolean
    get() = frame.presented
    set(value) { if (frame.presented != value) frame = frame.copy(presented = value, token = Any()) }

  // A native request revokes authority before WebView can asynchronously deliver onPageStarted.
  // An old commit arriving in this interval cannot re-open the previous document.
  fun navigationRequested() { frame = Frame(Phase.AWAITING_START, frame.presented) }
  fun historyRequested(proof: LegacyBackProof?) {
    frame = if (frame.phase == Phase.COMMITTED && proof != null)
      Frame(Phase.HISTORY, frame.presented, history = proof)
    else Frame(Phase.AWAITING_START, frame.presented)
  }
  fun waitingFor(proof: LegacyBackProof): Boolean = frame.phase == Phase.HISTORY && frame.history === proof
  fun sameDocumentHistory(proof: LegacyBackProof, observed: Boolean) {
    if (observed && waitingFor(proof)) frame = Frame(Phase.COMMITTED, frame.presented)
  }
  fun navigationStarted() { frame = Frame(Phase.LOADING, frame.presented) }
  fun committed(trusted: Boolean) {
    if (frame.phase == Phase.LOADING && trusted) frame = Frame(Phase.COMMITTED, frame.presented)
  }

  /** Existing content may be usable on resume, but work queued before a pause must not resume with it. */
  fun invalidatePendingCalls() { frame = frame.copy(token = Any()) }

  fun ticket(foreground: Boolean, unavailable: Boolean): Any? =
    frame.let { if (foreground && !unavailable && it.presented && it.phase == Phase.COMMITTED) it.token else null }

  fun state(foreground: Boolean, unavailable: Boolean): String = when {
    unavailable -> "document-unavailable"
    !foreground -> "background"
    ticket(foreground, unavailable) == null -> "document-unavailable"
    else -> "foreground-document"
  }
}

/** Not an authorization credential. The trusted app Document witnesses its own genuine history event.
 * No page content, history state, URL, or JS object escapes to native; only a boolean is returned. */
internal class LegacyBackProof(val expectedIndex: Int) {
  private val marker = java.util.UUID.randomUUID().toString()
  fun decide(script: String): String = """(() => {
    const r = $script;
    if (r === 'root' || r === 'unavailable') { try {
      const k = Symbol.for('dsh.native.legacyHistory.v1'), owner = document;
      let cell = owner[k];
      if (!cell) {
        cell = { armed: '', seen: '' };
        Object.defineProperty(owner, k, { value: cell });
        const changed = e => { if (e.isTrusted && document === owner) cell.seen = cell.armed; };
        window.addEventListener('popstate', changed, true);
        window.addEventListener('hashchange', changed, true);
      }
      cell.armed = '$marker'; cell.seen = '';
    } catch (_) {} }
    return r;
  })()"""
  fun observed(): String = """(() => { const c = document[Symbol.for('dsh.native.legacyHistory.v1')];
    return !!c && c.seen === '$marker' && c.armed === '$marker'; })()"""
}
