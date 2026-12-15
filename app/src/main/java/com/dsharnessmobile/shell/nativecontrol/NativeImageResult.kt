package com.dsharnessmobile.shell.nativecontrol

/** JNI 使用固定构造签名 (String, byte[])；元数据与编码图片 均由 Rust 产生。 */
internal class NativeImageResult(val metadata: String, val encoded: ByteArray?)
