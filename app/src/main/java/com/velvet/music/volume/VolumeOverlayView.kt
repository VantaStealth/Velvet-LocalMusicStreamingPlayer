package com.velvet.music.volume

import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.media.AudioManager
import android.view.MotionEvent
import android.view.View
import android.view.animation.LinearInterpolator
import com.velvet.music.data.Prefs
import java.util.Locale
import java.util.Random
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * The global volume surface drawn over other apps. Collapsed it echoes the
 * original Velvet pill: liquid orb, big reading, glowing rail and MIX pill.
 * Tapping MIX opens the full stream mixer without leaving the current app.
 */
class VolumeOverlayView(context: Context) : View(context) {

    var fraction: Float = 0f
        set(value) {
            field = value.coerceIn(0f, 1f)
            invalidate()
        }

    var accent: Int = 0xFFC21E2C.toInt()
        set(value) {
            field = value
            invalidate()
        }

    var bright: Int = 0xFFFF5B5B.toInt()
        set(value) {
            field = value
            invalidate()
        }

    /** Index into [velvetStreams] that the volume keys currently control. */
    var activeStreamIndex: Int = 0

    val isExpanded: Boolean get() = expanded

    var onInteraction: (() -> Unit)? = null
    var onModeChange: ((Boolean) -> Unit)? = null

    private val audioManager =
        context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val prefs = Prefs(context)

    private val streamValues = IntArray(velvetStreams.size)
    private val streamMax = IntArray(velvetStreams.size) { 15 }
    private var appVolume = 1f
    private var muted = false
    private var expanded = false

    // Fine mode: the system stream sits at its first step and the rail scales
    // Velvet from 0.00 to 1.00 of that step. Only applies to the media stream.
    private var fineMode = false
    private var fineValue = 1f
    private var displayFine = 1f
    private var lastTapAt = 0L
    private var lastTapX = 0f
    private var lastTapY = 0f

    private var draggingMusic = false
    private var draggingKind = -1
    private var draggingIndex = -1
    private var animator: ValueAnimator? = null
    private var phase = 0f

    // The system stream only accepts whole steps, but the surface does not have
    // to look stepped: these targets chase the real value every frame.
    private var displayFraction = 0f
    private var displayAppVolume = 1f
    private val displayStreams = FloatArray(velvetStreams.size)
    private var primed = false
    private var lastFrameNanos = 0L

    private val mixRect = RectF()
    private val levelRect = RectF()
    private val railRect = RectF()
    private val chevronRect = RectF()
    private val sliderHits = mutableListOf<SliderHit>()

    private val density = resources.displayMetrics.density
    private fun dp(value: Float) = value * density

    private val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val glowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val hairlinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val veinGlowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private val veinLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private val orbPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val orbBorderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val liquidPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val wavePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private val railPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val railBorderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val tickPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val knobPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val sliderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val sliderActivePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val sans = Typeface.create("sans-serif", Typeface.NORMAL)
    private val sansMedium = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    private val sansBold = Typeface.create("sans-serif", Typeface.BOLD)

    init {
        isClickable = true
        isFocusable = false
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (animator == null) {
            animator = ValueAnimator.ofFloat(0f, 1f).apply {
                duration = 3800L
                repeatCount = ValueAnimator.INFINITE
                interpolator = LinearInterpolator()
                addUpdateListener {
                    phase = it.animatedValue as Float
                    val now = System.nanoTime()
                    val dt = if (lastFrameNanos == 0L) 0.016f
                    else ((now - lastFrameNanos) / 1_000_000_000.0).toFloat()
                        .coerceIn(0.004f, 0.05f)
                    lastFrameNanos = now
                    val ease = 1f - exp(-dt * 15f)
                    displayFraction += (fraction - displayFraction) * ease
                    displayAppVolume += (appVolume - displayAppVolume) * ease
                    displayFine += (fineValue - displayFine) * ease
                    for (index in displayStreams.indices) {
                        val target = streamValues[index].toFloat() /
                            streamMax[index].coerceAtLeast(1)
                        displayStreams[index] += (target - displayStreams[index]) * ease
                    }
                    invalidate()
                }
                start()
            }
        }
    }

    override fun onDetachedFromWindow() {
        animator?.cancel()
        animator = null
        super.onDetachedFromWindow()
    }

    fun refresh() {
        val manager = audioManager ?: return
        for (index in velvetStreams.indices) {
            val stream = velvetStreams[index].stream
            streamMax[index] = runCatching { manager.getStreamMaxVolume(stream) }
                .getOrDefault(15).coerceAtLeast(1)
            streamValues[index] = runCatching { manager.getStreamVolume(stream) }
                .getOrDefault(0)
        }
        val active = activeStreamIndex.coerceIn(0, velvetStreams.lastIndex)
        fraction = streamValues[active].toFloat() / streamMax[active]
        muted = runCatching { manager.isStreamMute(velvetStreams[active].stream) }
            .getOrDefault(false)
        appVolume = prefs.appVolume.coerceIn(0f, 1.5f)
        if (fineMode) fineValue = appVolume.coerceIn(0f, 1f)
        if (!primed) {
            displayFraction = fraction
            displayAppVolume = appVolume
            displayFine = appVolume.coerceIn(0f, 1f)
            for (index in displayStreams.indices) {
                displayStreams[index] = streamValues[index].toFloat() /
                    streamMax[index].coerceAtLeast(1)
            }
            primed = true
        }
        invalidate()
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        setMeasuredDimension(
            dp(if (expanded) 304f else 96f).toInt(),
            dp(if (expanded) 584f else 352f).toInt()
        )
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        val x = event.x
        val y = event.y
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                onInteraction?.invoke()
                if (!expanded) {
                    if (mixRect.contains(x, y)) {
                        setExpanded(true)
                        return true
                    }
                    if (levelRect.contains(x, y)) {
                        val now = System.currentTimeMillis()
                        val close = now - lastTapAt <= 320L &&
                            kotlin.math.abs(x - lastTapX) <= dp(28f) &&
                            kotlin.math.abs(y - lastTapY) <= dp(28f)
                        if (close) {
                            lastTapAt = 0L
                            toggleFineMode()
                        } else {
                            lastTapAt = now
                            lastTapX = x
                            lastTapY = y
                        }
                        return true
                    }
                    lastTapAt = 0L
                    if (railRect.contains(x, y)) {
                        draggingMusic = true
                        applyRailTouch(y)
                        return true
                    }
                } else {
                    if (chevronRect.contains(x, y)) {
                        setExpanded(false)
                        return true
                    }
                    val hit = sliderHits.firstOrNull { it.bounds.contains(x, y) }
                    if (hit != null) {
                        draggingKind = hit.kind
                        draggingIndex = hit.index
                        applySlider(hit, x)
                        return true
                    }
                }
            }
            MotionEvent.ACTION_MOVE -> {
                if (draggingMusic) {
                    applyRailTouch(y)
                    onInteraction?.invoke()
                    return true
                }
                if (draggingKind >= 0) {
                    val hit = sliderHits.firstOrNull {
                        it.kind == draggingKind && it.index == draggingIndex
                    }
                    if (hit != null) {
                        applySlider(hit, x)
                        onInteraction?.invoke()
                    }
                    return true
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                draggingMusic = false
                draggingKind = -1
                draggingIndex = -1
                onInteraction?.invoke()
                return true
            }
        }
        return true
    }

    private fun setExpanded(value: Boolean) {
        if (expanded == value) return
        expanded = value
        if (value) fineMode = false
        draggingMusic = false
        draggingKind = -1
        requestLayout()
        invalidate()
        onModeChange?.invoke(value)
    }

    private fun applyRailTouch(y: Float) {
        if (railRect.height() <= 0f) return
        val level = ((railRect.bottom - y) / railRect.height()).coerceIn(0f, 1f)
        if (fineMode) {
            applyFine(level)
            return
        }
        applyStream(activeStreamIndex.coerceIn(0, velvetStreams.lastIndex), level)
    }

    private fun toggleFineMode() {
        if (activeStreamIndex != 0) return
        val manager = audioManager ?: return
        if (fineMode) {
            fineMode = false
            invalidate()
            return
        }
        // Fine mode parks the media stream on its first non-zero step and lets
        // the rail scale Velvet relative to that step from 0.00 to 1.00.
        val max = streamMax[0].coerceAtLeast(1)
        val step = 1.coerceAtMost(max)
        runCatching { manager.setStreamVolume(AudioManager.STREAM_MUSIC, step, 0) }
        streamValues[0] = step
        displayStreams[0] = step.toFloat() / max
        fraction = displayStreams[0]
        muted = false
        fineMode = true
        fineValue = 1f
        displayFine = 1f
        appVolume = 1f
        displayAppVolume = 1f
        prefs.appVolume = 1f
        sendAppVolume(1f)
        invalidate()
    }

    private fun applyFine(level: Float) {
        val value = level.coerceIn(0f, 1f)
        fineValue = value
        displayFine = value
        appVolume = value
        prefs.appVolume = value
        sendAppVolume(value)
        invalidate()
    }

    private fun sendAppVolume(value: Float) {
        context.sendBroadcast(
            Intent(ACTION_APP_VOLUME)
                .setPackage(context.packageName)
                .putExtra(EXTRA_VOLUME, value)
        )
    }

    private fun applySlider(hit: SliderHit, x: Float) {
        if (hit.trackWidth <= 0f) return
        val fraction = ((x - hit.trackLeft) / hit.trackWidth).coerceIn(0f, 1f)
        if (hit.kind == KIND_APP) {
            // The last third of the track is the boost region: up to +50%.
            val level = fraction * APP_VOLUME_MAX
            appVolume = level
            prefs.appVolume = level
            context.sendBroadcast(
                Intent(ACTION_APP_VOLUME)
                    .setPackage(context.packageName)
                    .putExtra(EXTRA_VOLUME, level)
            )
            invalidate()
        } else {
            applyStream(hit.index, fraction)
        }
    }

    private fun applyStream(index: Int, level: Float) {
        val manager = audioManager ?: return
        val max = streamMax[index].coerceAtLeast(1)
        val value = (level * max).roundToInt().coerceIn(0, max)
        runCatching { manager.setStreamVolume(velvetStreams[index].stream, value, 0) }
        streamValues[index] = value
        // Keep the continuous finger position; the OS rounds to its own step
        // underneath while the visible level keeps tracking the touch.
        displayStreams[index] = level
        if (index == activeStreamIndex.coerceIn(0, velvetStreams.lastIndex)) {
            fraction = level
            muted = false
        }
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (expanded) drawExpanded(canvas) else drawCollapsed(canvas)
    }

    // ---------------------------------------------------------------- collapsed

    private fun drawCollapsed(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val card = RectF(dp(6f), dp(6f), w - dp(6f), h - dp(6f))
        drawCard(canvas, card, dp(42f))

        val cx = w / 2f
        val orb = RectF(cx - dp(24f), card.top + dp(26f), cx + dp(24f), card.top + dp(88f))
        drawOrb(canvas, orb, dp(24f))

        val active = velvetStreams.getOrElse(
            activeStreamIndex.coerceIn(0, velvetStreams.lastIndex)
        ) { velvetStreams[0] }
        val fineLevel = if (draggingMusic) fineValue else displayFine
        val percent = (displayFraction * 100f).roundToInt()
        textPaint.textAlign = Paint.Align.CENTER
        textPaint.typeface = sansBold
        textPaint.letterSpacing = 0f
        textPaint.color = 0xFFF8F5FA.toInt()
        if (fineMode) {
            textPaint.textSize = dp(25f)
            canvas.drawText(
                String.format(Locale.US, "%.2f", fineLevel),
                cx, card.top + dp(130f), textPaint
            )
        } else if (muted) {
            textPaint.textSize = dp(20f)
            canvas.drawText("MUTE", cx, card.top + dp(126f), textPaint)
        } else {
            textPaint.textSize = dp(30f)
            canvas.drawText("$percent", cx, card.top + dp(132f), textPaint)
        }
        levelRect.set(cx - dp(40f), card.top + dp(98f), cx + dp(40f), card.top + dp(160f))

        textPaint.typeface = sansMedium
        textPaint.textSize = dp(9f)
        textPaint.letterSpacing = 0.30f
        textPaint.color = bright.withAlpha(225)
        canvas.drawText(
            if (fineMode) "FINE" else active.label.uppercase(Locale.US),
            cx, card.top + dp(152f), textPaint
        )
        textPaint.letterSpacing = 0f

        val railTop = card.top + dp(170f)
        val railBottom = card.bottom - dp(54f)
        val railHalf = dp(15f)
        val rail = RectF(cx - railHalf, railTop, cx + railHalf, railBottom)
        val radius = railHalf
        railRect.set(cx - dp(24f), railTop - dp(6f), cx + dp(24f), railBottom + dp(6f))

        railPaint.strokeWidth = dp(30f)
        railPaint.color = 0xFF17121D.toInt()
        canvas.drawLine(cx, railTop + radius, cx, railBottom - radius, railPaint)
        canvas.drawCircle(cx, railTop + radius, radius, railPaint)
        canvas.drawCircle(cx, railBottom - radius, radius, railPaint)

        railBorderPaint.strokeWidth = dp(1f)
        railBorderPaint.color = 0x33FFFFFF
        canvas.drawRoundRect(rail, radius, radius, railBorderPaint)

        tickPaint.strokeWidth = dp(1f)
        tickPaint.color = 0x2EFFFFFF
        for (step in 1..2) {
            val ty = railTop + (railBottom - railTop) * step / 3f
            canvas.drawLine(cx - dp(6f), ty, cx + dp(6f), ty, tickPaint)
        }

        val level = if (fineMode) fineLevel
        else if (muted) 0f
        else if (draggingMusic) fraction else displayFraction
        val knobY = railBottom - (railBottom - railTop) * level
        if (level > 0.004f) {
            val fillRect = RectF(cx - dp(11.5f), knobY, cx + dp(11.5f), railBottom)
            fillPaint.shader = LinearGradient(
                fillRect.left, knobY, fillRect.right, railBottom,
                intArrayOf(bright, accent, darken(accent, 0.45f)),
                floatArrayOf(0f, 0.45f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawRoundRect(fillRect, dp(11.5f), dp(11.5f), fillPaint)
            fillPaint.shader = null
        }

        knobPaint.color = accent.withAlpha(54)
        canvas.drawCircle(cx, knobY, dp(11f), knobPaint)
        knobPaint.color = bright.withAlpha(210)
        canvas.drawCircle(cx, knobY, dp(6.4f), knobPaint)
        knobPaint.color = 0xFFFFF3EC.toInt()
        canvas.drawCircle(cx, knobY, dp(4.2f), knobPaint)

        val mix = RectF(cx - dp(28f), card.bottom - dp(36f), cx + dp(28f), card.bottom - dp(12f))
        mixRect.set(mix)
        val mixRadius = mix.height() / 2f
        cardPaint.color = accent.withAlpha(28)
        canvas.drawRoundRect(mix, mixRadius, mixRadius, cardPaint)
        borderPaint.strokeWidth = dp(1f)
        borderPaint.color = accent.withAlpha(115)
        canvas.drawRoundRect(mix, mixRadius, mixRadius, borderPaint)
        textPaint.typeface = sansMedium
        textPaint.textSize = dp(8.5f)
        textPaint.letterSpacing = 0.32f
        textPaint.color = bright.withAlpha(230)
        textPaint.textAlign = Paint.Align.CENTER
        canvas.drawText("MIX", cx, mix.centerY() - (textPaint.descent() + textPaint.ascent()) / 2f, textPaint)
        textPaint.letterSpacing = 0f
    }

    // ----------------------------------------------------------------- expanded

    private fun drawExpanded(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val card = RectF(dp(6f), dp(6f), w - dp(6f), h - dp(6f))
        drawCard(canvas, card, dp(28f))

        textPaint.textAlign = Paint.Align.LEFT
        textPaint.typeface = sansMedium
        textPaint.textSize = dp(9f)
        textPaint.letterSpacing = 0.30f
        textPaint.color = bright.withAlpha(220)
        canvas.drawText("VOLUME", card.left + dp(20f), card.top + dp(30f), textPaint)
        textPaint.letterSpacing = 0f

        chevronRect.set(card.right - dp(46f), card.top + dp(10f), card.right - dp(14f), card.top + dp(42f))
        knobPaint.color = 0x0FFFFFFF
        canvas.drawCircle(chevronRect.centerX(), chevronRect.centerY(), chevronRect.width() / 2f, knobPaint)
        borderPaint.strokeWidth = dp(1f)
        borderPaint.color = 0x24FFFFFF
        canvas.drawCircle(chevronRect.centerX(), chevronRect.centerY(), chevronRect.width() / 2f, borderPaint)
        val chevron = Path().apply {
            moveTo(chevronRect.centerX() - dp(6f), chevronRect.centerY() - dp(2.5f))
            lineTo(chevronRect.centerX(), chevronRect.centerY() + dp(3.5f))
            lineTo(chevronRect.centerX() + dp(6f), chevronRect.centerY() - dp(2.5f))
        }
        tickPaint.strokeWidth = dp(1.4f)
        tickPaint.color = 0xFFB9B1C4.toInt()
        canvas.drawPath(chevron, tickPaint)

        val orb = RectF(
            card.left + dp(20f), card.top + dp(44f),
            card.left + dp(74f), card.top + dp(108f)
        )
        drawOrb(canvas, orb, dp(24f))

        textPaint.typeface = sansMedium
        textPaint.textSize = dp(19f)
        textPaint.color = 0xFFF8F5FA.toInt()
        canvas.drawText("Media", orb.right + dp(16f), card.top + dp(72f), textPaint)
        bodyPaint.textAlign = Paint.Align.LEFT
        bodyPaint.typeface = sans
        bodyPaint.textSize = dp(11f)
        bodyPaint.color = 0xC8A69DB2.toInt()
        canvas.drawText("Music and podcasts", orb.right + dp(16f), card.top + dp(92f), bodyPaint)

        textPaint.textAlign = Paint.Align.RIGHT
        textPaint.typeface = sansBold
        textPaint.textSize = dp(24f)
        textPaint.color = bright.withAlpha(240)
        canvas.drawText(
            if (muted) "MUTE" else "${(displayFraction * 100f).roundToInt()}",
            card.right - dp(20f), card.top + dp(78f), textPaint
        )
        textPaint.textAlign = Paint.Align.LEFT

        sliderHits.clear()
        var rowTop = card.top + dp(124f)
        velvetStreams.forEachIndexed { index, stream ->
            drawStreamRow(canvas, card, rowTop, index, stream)
            rowTop += dp(60f)
        }

        tickPaint.strokeWidth = dp(1f)
        tickPaint.color = 0x14FFFFFF
        canvas.drawLine(
            card.left + dp(20f), rowTop + dp(4f),
            card.right - dp(20f), rowTop + dp(4f), tickPaint
        )

        val channelTop = rowTop + dp(26f)
        knobPaint.color = accent
        canvas.drawCircle(card.left + dp(24f), channelTop - dp(4f), dp(4f), knobPaint)
        textPaint.typeface = sansMedium
        textPaint.textSize = dp(13f)
        textPaint.color = 0xFFF6F3FA.toInt()
        canvas.drawText("Velvet channel", card.left + dp(36f), channelTop, textPaint)
        val channelGain = if (draggingKind == KIND_APP) appVolume else displayAppVolume
        textPaint.textAlign = Paint.Align.RIGHT
        textPaint.textSize = dp(11f)
        textPaint.color = bright.withAlpha(230)
        canvas.drawText(
            "${(channelGain * 100f).roundToInt()}%",
            card.right - dp(20f), channelTop, textPaint
        )
        textPaint.textAlign = Paint.Align.LEFT

        bodyPaint.textSize = dp(10.5f)
        bodyPaint.color = 0xBCA69DB2.toInt()
        canvas.drawText(
            "Trims or boosts only Velvet, independent of the",
            card.left + dp(20f), channelTop + dp(18f), bodyPaint
        )
        canvas.drawText(
            "media stream.",
            card.left + dp(20f), channelTop + dp(33f), bodyPaint
        )

        val channelY = channelTop + dp(55f)
        val trackLeft = card.left + dp(20f)
        val trackRight = card.right - dp(20f)
        drawSlider(
            canvas, trackLeft, trackRight, channelY,
            (channelGain / APP_VOLUME_MAX).coerceIn(0f, 1f)
        )
        sliderHits += sliderHit(KIND_APP, 0, trackLeft, trackRight, channelY)

        bodyPaint.textSize = dp(10f)
        bodyPaint.color = 0xA86F677B.toInt()
        canvas.drawText(
            "Slide past 100% to push Velvet above a game",
            card.left + dp(20f), channelY + dp(30f), bodyPaint
        )
        canvas.drawText(
            "or video. Android shares one media stream",
            card.left + dp(20f), channelY + dp(44f), bodyPaint
        )
        canvas.drawText(
            "across apps, so lowering other apps needs root.",
            card.left + dp(20f), channelY + dp(58f), bodyPaint
        )
    }

    private fun drawStreamRow(
        canvas: Canvas,
        card: RectF,
        top: Float,
        index: Int,
        stream: VelvetStream
    ) {
        val left = card.left + dp(20f)
        val right = card.right - dp(20f)
        val active = index == 0
        val value = displayStreams.getOrElse(index) { 0f }

        textPaint.textAlign = Paint.Align.LEFT
        textPaint.typeface = sansMedium
        textPaint.textSize = dp(12.5f)
        textPaint.color = if (active) bright.withAlpha(245) else 0xFFF1EDF7.toInt()
        canvas.drawText(stream.label, left, top + dp(14f), textPaint)
        val labelWidth = textPaint.measureText(stream.label)

        bodyPaint.textAlign = Paint.Align.LEFT
        bodyPaint.typeface = sans
        bodyPaint.textSize = dp(10.5f)
        bodyPaint.color = 0xBCA69DB2.toInt()
        canvas.drawText(stream.detail, left + labelWidth + dp(9f), top + dp(14f), bodyPaint)

        textPaint.textAlign = Paint.Align.RIGHT
        textPaint.textSize = dp(11f)
        textPaint.color = if (active) bright.withAlpha(235) else 0xFFA69DB2.toInt()
        canvas.drawText(
            "${(value * 100f).roundToInt()}%",
            right, top + dp(14f), textPaint
        )
        textPaint.textAlign = Paint.Align.LEFT

        val sliderY = top + dp(35f)
        drawSlider(canvas, left, right, sliderY, value)
        sliderHits += sliderHit(KIND_STREAM, index, left, right, sliderY)
    }

    // -------------------------------------------------------------------- pieces

    private fun drawCard(canvas: Canvas, card: RectF, radius: Float) {
        glowPaint.strokeWidth = dp(6f)
        glowPaint.color = accent.withAlpha(16)
        val outer = RectF(card)
        outer.inset(-dp(2.4f), -dp(2.4f))
        canvas.drawRoundRect(outer, radius + dp(2.4f), radius + dp(2.4f), glowPaint)

        // A near-solid base keeps launcher icons and game HUDs from bleeding
        // through the panel while the liquid and veins keep the surface alive.
        cardPaint.color = 0xFF100A16.toInt()
        canvas.drawRoundRect(card, radius, radius, cardPaint)
        cardPaint.shader = LinearGradient(
            card.left, card.top, card.left, card.bottom,
            intArrayOf(0xFA1C1024.toInt(), 0xF90D0812.toInt(), 0xF708060C.toInt()),
            floatArrayOf(0f, 0.55f, 1f),
            Shader.TileMode.CLAMP
        )
        canvas.drawRoundRect(card, radius, radius, cardPaint)
        cardPaint.shader = null

        val clip = Path().apply { addRoundRect(card, radius, radius, Path.Direction.CW) }
        canvas.save()
        canvas.clipPath(clip)
        drawVeins(canvas, card)
        canvas.restore()

        borderPaint.strokeWidth = dp(1.1f)
        borderPaint.color = accent.withAlpha(95)
        canvas.drawRoundRect(card, radius, radius, borderPaint)
    }

    private fun drawVeins(canvas: Canvas, card: RectF) {
        val random = Random(41)
        val count = if (expanded) 8 else 5
        veinGlowPaint.strokeWidth = dp(5f)
        veinGlowPaint.color = accent.withAlpha(13)
        veinLinePaint.strokeWidth = dp(1f)
        veinLinePaint.color = accent.withAlpha(46)
        repeat(count) {
            val path = Path()
            var x = card.left - card.width() * 0.06f
            var y = card.top + card.height() * random.nextFloat()
            path.moveTo(x, y)
            val segments = 4 + random.nextInt(3)
            val stepX = card.width() / segments * (0.72f + random.nextFloat() * 0.55f)
            repeat(segments) {
                val nextX = x + stepX
                val nextY = y + (random.nextFloat() - 0.5f) * card.height() * 0.46f
                path.cubicTo(
                    x + stepX * 0.4f, y + (random.nextFloat() - 0.5f) * card.height() * 0.3f,
                    x + stepX * 0.78f, nextY + (random.nextFloat() - 0.5f) * card.height() * 0.2f,
                    nextX, nextY
                )
                x = nextX
                y = nextY
            }
            canvas.drawPath(path, veinGlowPaint)
            canvas.drawPath(path, veinLinePaint)
        }
    }

    private fun drawOrb(canvas: Canvas, orb: RectF, radius: Float) {
        cardPaint.color = 0xF2150D19.toInt()
        canvas.drawRoundRect(orb, radius, radius, cardPaint)

        val level = if (fineMode) fineValue.coerceIn(0f, 1f)
        else if (muted) 0f else fraction.coerceIn(0f, 1f)
        val wavePhase = (phase * 2f * PI).toFloat()
        val bubblePhase = phase
        val surface = orb.bottom - orb.height() * level
        val clip = Path().apply { addRoundRect(orb, radius, radius, Path.Direction.CW) }
        canvas.save()
        canvas.clipPath(clip)

        canvas.drawRect(orb.left, orb.top, orb.right, orb.bottom, radialHaze(orb))
        if (level > 0.001f) {
            // The whole body sloshes a degree or two, the surface rolls, and the
            // bubbles climb and pop so the jar never looks switched off.
            canvas.save()
            canvas.rotate(sin(phase * 2f * PI * 2f).toFloat() * 1.6f, orb.centerX(), orb.bottom)

            liquidPaint.shader = LinearGradient(
                orb.left, surface, orb.left, orb.bottom,
                intArrayOf(bright, accent, darken(accent, 0.32f)),
                floatArrayOf(0f, 0.55f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawRect(orb.left, surface, orb.right, orb.bottom, liquidPaint)
            liquidPaint.shader = null

            val surfaceLine = Path()
            surfaceLine.moveTo(orb.left, surface)
            var x = orb.left
            while (x <= orb.right) {
                val u = (x - orb.left) / orb.width()
                val y = surface +
                    sin(u * 4.6f + wavePhase) * dp(2.4f) +
                    sin(u * 9.1f - wavePhase * 1.7f) * dp(1.1f)
                surfaceLine.lineTo(x, y)
                x += dp(2f)
            }

            val wave = Path(surfaceLine).apply {
                lineTo(orb.right, orb.bottom)
                lineTo(orb.left, orb.bottom)
                close()
            }
            canvas.drawPath(wave, liquidPaint.apply {
                shader = LinearGradient(
                    orb.left, surface, orb.left, orb.bottom,
                    intArrayOf(bright.withAlpha(245), accent, darken(accent, 0.4f)),
                    floatArrayOf(0f, 0.5f, 1f),
                    Shader.TileMode.CLAMP
                )
            })
            liquidPaint.shader = null

            wavePaint.strokeWidth = dp(1.3f)
            wavePaint.color = 0x66FFFFFF
            canvas.drawPath(surfaceLine, wavePaint)

            drawBubbles(canvas, orb, surface, bubblePhase)
            canvas.restore()
        } else {
            drawBubbles(canvas, orb, orb.bottom, bubblePhase)
        }

        canvas.drawRect(orb.left, orb.top, orb.right, orb.top + orb.height() * 0.42f, topShade(orb))
        canvas.restore()

        orbBorderPaint.strokeWidth = dp(1f)
        orbBorderPaint.color = 0x38FFFFFF
        canvas.drawRoundRect(orb, radius, radius, orbBorderPaint)
        orbBorderPaint.color = accent.withAlpha(72)
        canvas.drawRoundRect(
            RectF(orb.left + dp(1f), orb.top + dp(1f), orb.right - dp(1f), orb.bottom - dp(1f)),
            radius, radius, orbBorderPaint
        )
    }

    private fun drawBubbles(canvas: Canvas, orb: RectF, surface: Float, phase: Float) {
        val bottom = orb.bottom
        val travel = (bottom - surface).coerceAtLeast(dp(8f))
        for (index in 0 until 7) {
            val progress = (phase + index / 7f) % 1f
            val rise = progress * travel
            val y = bottom - rise
            if (y < surface + dp(1f) || y > bottom) continue
            val alpha = (150 * (1f - progress * 0.65f)).roundToInt().coerceIn(24, 150)
            val radius = dp(1.1f + (index % 3) * 0.7f)
            val drift = sin(progress * 2f * PI.toFloat() * 2f + index) * dp(4.2f)
            knobPaint.color = Color.argb(alpha, 255, 255, 255)
            canvas.drawCircle(orb.centerX() + drift, y, radius, knobPaint)
            knobPaint.color = Color.argb(alpha / 3, 255, 255, 255)
            canvas.drawCircle(orb.centerX() + drift - radius * 0.4f, y - radius * 0.4f, radius * 0.4f, knobPaint)
        }

        // Popping ring at the surface just before each bubble restarts.
        for (index in 0 until 7) {
            val progress = (phase + index / 7f) % 1f
            if (progress < 0.82f) continue
            val pop = (progress - 0.82f) / 0.18f
            val alpha = ((1f - pop) * 110).roundToInt().coerceIn(0, 110)
            tickPaint.strokeWidth = dp(1f)
            tickPaint.color = Color.argb(alpha, 255, 255, 255)
            val drift = sin(progress * 2f * PI.toFloat() * 2f + index) * dp(4.2f)
            canvas.drawCircle(
                orb.centerX() + drift,
                surface + dp(1f),
                dp(1.2f + pop * 3.4f),
                tickPaint
            )
        }
    }

    private fun radialHaze(orb: RectF): Paint {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.shader = RadialGradient(
            orb.centerX(), orb.top + orb.height() * 0.55f, orb.width() * 0.75f,
            intArrayOf(accent.withAlpha(28), Color.TRANSPARENT),
            null, Shader.TileMode.CLAMP
        )
        return paint
    }

    private fun topShade(orb: RectF): Paint {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        return paint.apply {
            shader = LinearGradient(
                orb.left, orb.top, orb.left, orb.top + orb.height() * 0.5f,
                intArrayOf(0xB308060C.toInt(), Color.TRANSPARENT),
                null, Shader.TileMode.CLAMP
            )
        }
    }

    private fun drawSlider(
        canvas: Canvas,
        left: Float,
        right: Float,
        y: Float,
        value: Float
    ) {
        val level = value.coerceIn(0f, 1f)
        sliderPaint.strokeWidth = dp(2.4f)
        sliderPaint.color = 0x3AFFFFFF
        canvas.drawLine(left, y, right, y, sliderPaint)

        val tip = left + (right - left) * level
        sliderActivePaint.strokeWidth = dp(2.8f)
        sliderActivePaint.shader = LinearGradient(
            left, y, right, y,
            intArrayOf(accent.withAlpha(190), bright),
            null, Shader.TileMode.CLAMP
        )
        canvas.drawLine(left, y, tip, y, sliderActivePaint)
        sliderActivePaint.shader = null

        knobPaint.color = accent.withAlpha(58)
        canvas.drawCircle(tip, y, dp(8.5f), knobPaint)
        knobPaint.color = 0xFFFFF7F1.toInt()
        canvas.drawCircle(tip, y, dp(4.6f), knobPaint)
        knobPaint.color = accent.withAlpha(200)
        canvas.drawCircle(tip, y, dp(2f), knobPaint)
    }

    private fun darken(color: Int, amount: Float): Int {
        val keep = (1f - amount).coerceIn(0f, 1f)
        return Color.rgb(
            (Color.red(color) * keep).roundToInt(),
            (Color.green(color) * keep).roundToInt(),
            (Color.blue(color) * keep).roundToInt()
        )
    }

    private fun Int.withAlpha(alpha: Int): Int =
        (this and 0x00FFFFFF) or ((alpha.coerceIn(0, 255)) shl 24)

    private fun sliderHit(
        kind: Int,
        index: Int,
        left: Float,
        right: Float,
        centerY: Float
    ) = SliderHit(
        kind,
        index,
        left,
        right,
        RectF(
            left - dp(12f), centerY - dp(17f),
            right + dp(12f), centerY + dp(17f)
        )
    )

    private class SliderHit(
        val kind: Int,
        val index: Int,
        val trackLeft: Float,
        val trackRight: Float,
        val bounds: RectF
    ) {
        val trackWidth: Float get() = trackRight - trackLeft
    }

    private companion object {
        const val KIND_STREAM = 0
        const val KIND_APP = 1
        const val APP_VOLUME_MAX = 1.5f
    }
}
