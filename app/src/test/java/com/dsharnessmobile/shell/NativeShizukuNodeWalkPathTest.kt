package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Regression tests for NativeShizukuNode.walkPath bounds-checked traversal:
 * a shrinking UI tree must return null (node-missing) without throwing out of
 * ShellUiAutomation.withConnection or double-recycling nodes.
 */
class NativeShizukuNodeWalkPathTest {
  private class FakeTreeNode(
    val id: String,
    val children: List<FakeTreeNode> = emptyList(),
    private val throwOutOfBounds: Boolean = false,
  ) {
    var recycles = 0
    var getChildCalls = 0
    fun child(index: Int): FakeTreeNode? {
      getChildCalls++
      if (index !in children.indices) {
        if (throwOutOfBounds) throw ArrayIndexOutOfBoundsException(index)
        return null
      }
      return children[index]
    }
  }

  @Test
  fun walkPathReturnsNullWithoutThrowingOrDoubleRecyclingWhenTreeShrinks() {
    val leaf = FakeTreeNode("leaf")
    val mid = FakeTreeNode("mid", listOf(leaf), throwOutOfBounds = true)
    val root = FakeTreeNode("root", listOf(mid), throwOutOfBounds = true)

    val found = NativeShizukuNode.walkPath(
      root = root,
      path = intArrayOf(0, 2),
      childCount = { it.children.size },
      getChild = { node, idx -> node.child(idx) },
      recycle = { it.recycles++ },
    )
    assertNull(found)
    assertEquals("Out-of-bounds index must not invoke getChild", 0, mid.getChildCalls)
    assertEquals(1, root.recycles)
    assertEquals(1, mid.recycles)
    assertEquals(0, leaf.recycles)
  }

  @Test
  fun walkPathCatchesConcurrentGetChildExceptionAndRecyclesCurrentNodeOnce() {
    val root = FakeTreeNode("root", emptyList(), throwOutOfBounds = true)
    val found = NativeShizukuNode.walkPath(
      root = root,
      path = intArrayOf(0),
      childCount = { 1 },
      getChild = { node, idx -> node.child(idx) },
      recycle = { it.recycles++ },
    )
    assertNull(found)
    assertEquals(1, root.getChildCalls)
    assertEquals(1, root.recycles)
  }

  @Test
  fun walkPathReturnsTargetNodeAndRecyclesOnlyAncestors() {
    val leaf = FakeTreeNode("leaf")
    val mid = FakeTreeNode("mid", listOf(leaf))
    val root = FakeTreeNode("root", listOf(mid))

    val found = NativeShizukuNode.walkPath(
      root = root,
      path = intArrayOf(0, 0),
      childCount = { it.children.size },
      getChild = { node, idx -> node.child(idx) },
      recycle = { it.recycles++ },
    )
    assertNotNull(found)
    assertEquals("leaf", found!!.id)
    assertEquals(1, root.recycles)
    assertEquals(1, mid.recycles)
    assertEquals(0, leaf.recycles)
  }
}
