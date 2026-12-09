package com.voipvc.bridge

import android.content.Context
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import java.io.ByteArrayOutputStream
import java.nio.ByteOrder
import java.util.Calendar
import java.util.TimeZone
import kotlin.math.roundToInt

/** Decodes a raw audio resource into 16 kHz mono 16-bit PCM for cellular uplink playback. */
internal object GreetingAudioDecoder {
    private val PERU_TIME_ZONE: TimeZone = TimeZone.getTimeZone("America/Lima")

    @Volatile private var cachedResId: Int = 0
    @Volatile private var cachedPcm: ByteArray? = null

    /** Selects the greeting audio resource according to Peru time (America/Lima). */
    fun selectGreetingResId(hourOfDay: Int = peruHourOfDay()): Int = when {
        hourOfDay < 13 -> R.raw.manana
        hourOfDay < 18 -> R.raw.holaprueba
        else -> R.raw.noche
    }

    internal fun peruHourOfDay(): Int =
        Calendar.getInstance(PERU_TIME_ZONE).get(Calendar.HOUR_OF_DAY)

    @Synchronized
    fun decodeRawToPcm16kMono(context: Context, resId: Int): ByteArray {
        if (cachedResId == resId) {
            cachedPcm?.let { return it }
        }
        val afd = context.resources.openRawResourceFd(resId)
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        try {
            extractor.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            var trackIndex = -1
            var trackFormat: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val mime = fmt.getString(MediaFormat.KEY_MIME).orEmpty()
                if (mime.startsWith("audio/")) {
                    trackIndex = i
                    trackFormat = fmt
                    break
                }
            }
            check(trackIndex >= 0 && trackFormat != null) { "No se encontró pista de audio en el saludo" }
            extractor.selectTrack(trackIndex)

            val mime = trackFormat.getString(MediaFormat.KEY_MIME)!!
            var sampleRate = trackFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            var channelCount = trackFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)

            codec = MediaCodec.createDecoderByType(mime)
            codec.configure(trackFormat, null, null, 0)
            codec.start()

            val rawPcm = ByteArrayOutputStream()
            val info = MediaCodec.BufferInfo()
            var inputDone = false
            var outputDone = false

            while (!outputDone) {
                if (!inputDone) {
                    val inIdx = codec.dequeueInputBuffer(10_000)
                    if (inIdx >= 0) {
                        val inBuf = codec.getInputBuffer(inIdx)!!
                        val sampleSize = extractor.readSampleData(inBuf, 0)
                        if (sampleSize < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            inputDone = true
                        } else {
                            codec.queueInputBuffer(inIdx, 0, sampleSize, extractor.sampleTime, 0)
                            extractor.advance()
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(info, 10_000)
                when {
                    outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val fmt = codec.outputFormat
                        if (fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                            sampleRate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        }
                        if (fmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                            channelCount = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        }
                    }
                    outIdx >= 0 -> {
                        if (info.size > 0) {
                            val outBuf = codec.getOutputBuffer(outIdx)!!
                            outBuf.position(info.offset)
                            outBuf.limit(info.offset + info.size)
                            val chunk = ByteArray(info.size)
                            outBuf.get(chunk)
                            rawPcm.write(chunk)
                        }
                        codec.releaseOutputBuffer(outIdx, false)
                        if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            outputDone = true
                        }
                    }
                }
            }

            val pcm16k = toMono16k(rawPcm.toByteArray(), sampleRate, channelCount)
            cachedResId = resId
            cachedPcm = pcm16k
            return pcm16k
        } finally {
            try { codec?.stop() } catch (_: Exception) {}
            try { codec?.release() } catch (_: Exception) {}
            try { extractor.release() } catch (_: Exception) {}
            try { afd.close() } catch (_: Exception) {}
        }
    }

    private fun toMono16k(pcmBytes: ByteArray, sampleRate: Int, channels: Int): ByteArray {
        val totalSamples = pcmBytes.size / 2
        val frames = totalSamples / channels.coerceAtLeast(1)
        if (frames <= 0) return ByteArray(0)

        val mono = ShortArray(frames)
        val bb = java.nio.ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until frames) {
            var sum = 0
            for (c in 0 until channels) {
                sum += bb.short.toInt()
            }
            mono[i] = (sum / channels).toShort()
        }

        if (sampleRate == 16000) {
            val out = ByteArray(mono.size * 2)
            java.nio.ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(mono)
            return out
        }

        val outFrames = ((frames.toDouble() * 16000.0) / sampleRate.toDouble()).roundToInt().coerceAtLeast(1)
        val resampled = ShortArray(outFrames)
        val ratio = (frames - 1).toDouble() / (outFrames - 1).coerceAtLeast(1).toDouble()
        for (i in 0 until outFrames) {
            val pos = i * ratio
            val idx = pos.toInt().coerceIn(0, frames - 1)
            val next = (idx + 1).coerceAtMost(frames - 1)
            val frac = pos - idx
            val sample = mono[idx] + (mono[next] - mono[idx]) * frac
            resampled[i] = sample.roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        }
        val out = ByteArray(resampled.size * 2)
        java.nio.ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(resampled)
        return out
    }
}
