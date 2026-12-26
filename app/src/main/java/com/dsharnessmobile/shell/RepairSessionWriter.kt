package com.dsharnessmobile.shell

import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** 只有同一个会话的完整快照才能互相替代。锁内不做文件 IO，也不等待主线程。 */
internal class RepairSessionWriter(private val save: (RepairConversation) -> Unit) {
  private val lock = java.lang.Object()
  private val pending = linkedMapOf<String, RepairConversation>()
  private val failures = linkedMapOf<String, Throwable>()
  private var inFlight: RepairConversation? = null
  private var running = false

  fun submit(session: RepairConversation) {
    synchronized(lock) {
      pending[session.id] = session
      if (!running) {
        running = true
        Thread(::drain, "dsh-repair-session-writer").apply { isDaemon = true }.start()
      }
    }
  }

  // 旋转或立刻切回旧会话时，盘上的版本可能落后一笔。读取方只对副本做修改。
  fun latest(id: String): RepairConversation? = synchronized(lock) {
    pending[id] ?: inFlight?.takeIf { it.id == id }
  }

  /** 给后台调用者和测试的有界等待。超时不接管写入，也不丢弃队列。 */
  fun flush(timeoutMs: Long = 2_000L): Boolean {
    val budget = TimeUnit.MILLISECONDS.toNanos(timeoutMs.coerceAtLeast(0L))
    val started = System.nanoTime()
    synchronized(lock) {
      while (running) {
        val remaining = budget - (System.nanoTime() - started)
        if (remaining <= 0L) return false
        try {
          TimeUnit.NANOSECONDS.timedWait(lock, remaining)
        } catch (_: InterruptedException) {
          Thread.currentThread().interrupt()
          return false
        }
      }
      return failures.isEmpty()
    }
  }

  internal fun lastFailure(): Throwable? = synchronized(lock) { failures.values.lastOrNull() }

  private fun drain() {
    while (true) {
      val snapshot = synchronized(lock) {
        val next = pending.values.firstOrNull()
        if (next == null) {
          running = false
          lock.notifyAll()
          return
        }
        pending.remove(next.id)
        inFlight = next
        next
      }
      val failure = runCatching { save(snapshot) }.exceptionOrNull()
      synchronized(lock) {
        inFlight = null
        failures.remove(snapshot.id)
        if (failure != null) failures[snapshot.id] = failure
      }
    }
  }
}

/** 页面退出时唤醒后台调用者。已排队的旧任务即使稍后上主线程也不会执行。 */
internal class RepairUiCalls(private val timeoutMs: Long = 5_000L) {
  private val calls = mutableSetOf<FutureTask<*>>()
  private var closed = false

  fun <T> call(post: (Runnable) -> Unit, block: () -> T): T {
    val task = FutureTask { block() }
    synchronized(calls) {
      if (closed) throw InterruptedException()
      calls.add(task)
    }
    try {
      post(task)
      return task.get(timeoutMs, TimeUnit.MILLISECONDS)
    } catch (_: CancellationException) {
      throw InterruptedException()
    } catch (_: TimeoutException) {
      throw InterruptedException("Repair UI timed out")
    } catch (error: ExecutionException) {
      val cause = error.cause
      if (cause is InterruptedException) throw cause
      throw RuntimeException(cause)
    } finally {
      task.cancel(false)
      synchronized(calls) { calls.remove(task) }
    }
  }

  fun close() {
    synchronized(calls) {
      closed = true
      calls.forEach { it.cancel(false) }
      calls.clear()
    }
  }
}

/**
 * 会话数组的**结构化深拷贝**，用于在提交线程上取一份不会被后续改写污染的快照。
 *
 * 为什么不用「`toString()` 再 `JSONArray(...)` 解析回来」：那正是修前会话写盘路径上的
 * 序列化开销（整份历史过一次字符串再解析回来），而且它发生在提交线程上。递归拷贝是
 * O(元素数) 的结构复制，不产生整份字符串，于是真正的 `toString()` 与文件写都落到写线程。
 * 语义与旧实现一致：快照冻结的是**调用那一刻**的内容。
 */
internal object RepairSessionJson {
  fun copy(array: JSONArray): JSONArray {
    val result = JSONArray()
    for (index in 0 until array.length()) {
      when (val value = array.opt(index)) {
        is JSONObject -> result.put(copy(value))
        is JSONArray -> result.put(copy(value))
        else -> result.put(value)
      }
    }
    return result
  }

  private fun copy(source: JSONObject): JSONObject {
    val result = JSONObject()
    val keys = source.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      when (val value = source.opt(key)) {
        is JSONObject -> result.put(key, copy(value))
        is JSONArray -> result.put(key, copy(value))
        else -> result.put(key, value)
      }
    }
    return result
  }
}