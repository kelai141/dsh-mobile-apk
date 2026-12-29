package com.dsharnessmobile.shell;

/** Bound to a single authorized managed insertion. No editor content crosses this callback. */
interface ICuaEditGate {
    boolean authorizeText();
    boolean confirmText();
    boolean authorizeCaret();
    boolean confirmCaret();
}
