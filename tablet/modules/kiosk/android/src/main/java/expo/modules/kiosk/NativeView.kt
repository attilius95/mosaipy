package expo.modules.kiosk

import android.content.Context
import android.view.View
import android.view.ViewGroup
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

/**
 * <NativeView handle={h} />: puts ANY Android View built through the bridge (a map, a PDF
 * viewer, an SDK's view, a SurfaceView) inside the mini app's layout. It takes the size
 * React Native gives it.
 */
class NativeView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private var child: View? = null
  private var handle = 0

  fun set(h: Int) {
    handle = h
    val v = if (h > 0) Bridge.objectFor(h) as? View else null
    if (v === child) return
    child?.let { removeView(it) }
    child = v
    if (v != null) {
      (v.parent as? ViewGroup)?.removeView(v)
      addView(v, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
      measureChild()
    }
  }

  private fun measureChild() {
    val v = child ?: return
    v.measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY))
    v.layout(0, 0, width, height)
  }

  // React Native decides the size of this view, not of its native children: they are
  // redone by hand, also when the child asks for a new layout.
  private val remeasure = Runnable { measureChild() }
  override fun requestLayout() { super.requestLayout(); post(remeasure) }
  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) { measureChild() }
  override fun onSizeChanged(w: Int, h: Int, ow: Int, oh: Int) { super.onSizeChanged(w, h, ow, oh); post(remeasure) }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    // Releases the child: the mini app can put it elsewhere. Reattached, it takes it back.
    child?.let { removeView(it) }
    child = null
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (child == null && handle > 0) set(handle)
  }
}

class NativeViewModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("MosaipyNativeView")
    View(NativeView::class) {
      Prop("handle") { v: NativeView, h: Int -> v.set(h) }
    }
  }
}
