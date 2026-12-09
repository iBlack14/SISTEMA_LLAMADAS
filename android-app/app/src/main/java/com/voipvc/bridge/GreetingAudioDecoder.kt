package com.voipvc.bridge

import android.content.Context
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.Calendar
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/** Decodes a raw or downloaded audio greeting into 16 kHz mono 16-bit PCM for cellular uplink playback. */
internal object GreetingAudioDecoder {
    data class GreetingSelection(
        val resId: Int,
        val customFile: File?,
        val cacheKey: String,
        val customRequired: Boolean = false
    )
    private data class TrackDownload(val slot: String, val sha256: String, val path: String, val filename: String)

    private const val TAG = "GreetingDecoder"
    private const val PREFS_NAME = "voip_greeting_prefs"
    private val PERU_TIME_ZONE: TimeZone = TimeZone.getTimeZone("America/Lima")
    private val downloadWorker = Executors.newSingleThreadExecutor()
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    @Volatile private var cachedKey: String = ""
    @Volatile private var cachedPcm: ByteArray? = null

    /** Selects the greeting audio resource according to Peru time (America/Lima). */
    fun selectGreetingResId(hourOfDay: Int = peruHourOfDay()): Int = when {
        hourOfDay < 13 -> R.raw.manana
        hourOfDay < 18 -> R.raw.holaprueba
        else -> R.raw.noche
    }

    internal fun peruHourOfDay(): Int =
        Calendar.getInstance(PERU_TIME_ZONE).get(Calendar.HOUR_OF_DAY)

    fun resolveGreetingSelection(context: Context, hourOfDay: Int = peruHourOfDay()): GreetingSelection {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val mode = prefs.getString("mode", "auto") ?: "auto"
        val afternoonHour = prefs.getInt("afternoon_hour", 13).coerceIn(0, 22)
        val nightHour = prefs.getInt("night_hour", 18).coerceIn(afternoonHour + 1, 23)
        val profileId = prefs.getInt("profile_id", 0)

        val slot = when (mode) {
            "morning", "afternoon", "night" -> mode
            else -> when {
                hourOfDay < afternoonHour -> "morning"
                hourOfDay < nightHour -> "afternoon"
                else -> "night"
            }
        }
        val fallbackResId = when (slot) {
            "morning" -> R.raw.manana
            "night" -> R.raw.noche
            else -> R.raw.holaprueba
        }
        val sha256 = prefs.getString("${slot}_sha256", "").orEmpty()
        if (profileId > 0 && sha256.isNotBlank()) {
            val filename = prefs.getString("${slot}_filename", "").orEmpty()
            val file = trackFile(context, profileId, slot, sha256, filename)
            if (file.isFile && file.length() > 0L) {
                return GreetingSelection(fallbackResId, file, "file:${sha256}", customRequired = true)
            }
            return GreetingSelection(fallbackResId, null, "missing:${sha256}", customRequired = true)
        }
        return GreetingSelection(fallbackResId, null, "raw:${fallbackResId}")
    }

    fun applyRemoteConfig(
        context: Context,
        config: JSONObject,
        baseUrl: String,
        tokenProvider: () -> String,
        onStatus: ((JSONObject) -> Unit)? = null
    ) {
        val appContext = context.applicationContext
        downloadWorker.execute {
            val profileId = config.optInt("profileId", 0)
            try {
                val mode = config.optString("mode", "auto")
                val downloadToken = config.optString("downloadToken", "").trim()
                val afternoonHour = config.optInt("afternoonHour", 13).coerceIn(0, 22)
                val nightHour = config.optInt("nightHour", 18).coerceIn(afternoonHour + 1, 23)
                val tracks = config.optJSONObject("tracks")

                val editor = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
                    .putInt("profile_id", profileId)
                    .putString("mode", mode)
                    .putInt("afternoon_hour", afternoonHour)
                    .putInt("night_hour", nightHour)

                val slots = listOf("morning", "afternoon", "night")
                val downloads = mutableListOf<TrackDownload>()
                val results = JSONObject()
                for (slot in slots) {
                    val track = tracks?.optJSONObject(slot)
                    val hasCustom = track?.optBoolean("hasCustom", false) == true
                    val sha256 = track?.optString("sha256", "").orEmpty()
                    val path = track?.optString("path", "").orEmpty()
                    if (hasCustom && sha256.isNotBlank()) {
                        val filename = track?.optString("filename", "").orEmpty()
                        editor.putString("${slot}_sha256", sha256)
                        editor.putString("${slot}_filename", filename)
                        if (path.isNotBlank()) {
                            downloads.add(TrackDownload(slot, sha256, path, filename))
                        } else {
                            results.put(slot, "failed_url")
                        }
                    } else {
                        editor.remove("${slot}_sha256")
                        editor.remove("${slot}_filename")
                    }
                }
                editor.apply()

                for ((slot, sha256, path, filename) in downloads) {
                    val target = trackFile(appContext, profileId, slot, sha256, filename)
                    val downloadResult = if (target.isFile && target.length() > 0L) {
                        "cached"
                    } else {
                        downloadTrack(baseUrl, path, tokenProvider, sha256, target, downloadToken)
                    }
                    results.put(slot, if (downloadResult == "cached" || downloadResult == "downloaded") {
                        try {
                            val selection = GreetingSelection(
                                fallbackResIdFor(slot),
                                target,
                                "file:$sha256",
                                customRequired = true
                            )
                            check(decodeSelectionToPcm16kMono(appContext, selection).isNotEmpty()) {
                                "El audio no contiene muestras decodificables"
                            }
                            downloadResult
                        } catch (error: Exception) {
                            Log.w(TAG, "Custom audio decode validation failed for $slot: ${error.message}")
                            "failed_decode:${error.javaClass.simpleName}:${error.message.orEmpty().take(60)}"
                        }
                    } else {
                        downloadResult
                    })
                }
                val detail = greetingDownloadDetail(results.keys().asSequence()
                    .associateWith { key -> results.optString(key, "") })
                val ok = detail == "sincronizado"
                val status = JSONObject()
                    .put("ok", ok)
                    .put("profileId", profileId)
                    .put("profileName", config.optString("profileName", ""))
                    .put("tracks", results)
                    .put("detail", detail)
                onStatus?.invoke(status)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to apply remote greeting config: ${e.message}")
                onStatus?.invoke(JSONObject()
                    .put("ok", false)
                    .put("profileId", profileId)
                    .put("profileName", config.optString("profileName", ""))
                    .put("detail", "error:${e.message.orEmpty().take(100)}"))
            }
        }
    }

    internal fun audioFileExtension(filename: String): String {
        val extension = filename.substringAfterLast('.', "").lowercase()
        return extension.takeIf { it in setOf("mp3", "wav", "m4a", "ogg", "aac") } ?: "mp3"
    }

    private fun fallbackResIdFor(slot: String): Int = when (slot) {
        "morning" -> R.raw.manana
        "night" -> R.raw.noche
        else -> R.raw.holaprueba
    }

    internal fun greetingDownloadDetail(results: Map<String, String>): String {
        val failures = results.filterValues { it != "cached" && it != "downloaded" }
        if (failures.isEmpty()) return "sincronizado"
        return failures.entries.joinToString("; ") { (slot, result) ->
            val slotName = when (slot) {
                "morning" -> "Mañana"
                "afternoon" -> "Tarde"
                "night" -> "Noche"
                else -> slot
            }
            val reason = when {
                result.startsWith("failed_http_") -> "HTTP ${result.removePrefix("failed_http_")}"
                result == "failed_url" -> "URL de descarga vacía"
                result == "failed_network" -> "error de red o tiempo de espera"
                result == "failed_empty" -> "el servidor devolvió el audio vacío"
                result == "failed_sha" -> "el archivo descargado no coincide con su checksum"
                result == "failed_write" -> "no se pudo guardar el archivo"
                result.startsWith("failed_decode:") ->
                    "audio descargado, pero Android no lo puede decodificar (${result.removePrefix("failed_decode:")})"
                else -> result
            }
            "$slotName: $reason"
        }
    }

    private fun trackFile(context: Context, profileId: Int, slot: String, sha256: String, filename: String): File {
        val dir = File(context.filesDir, "greetings")
        if (!dir.exists()) dir.mkdirs()
        return File(dir, "profile_${profileId}_${slot}_${sha256}.${audioFileExtension(filename)}")
    }

    private fun downloadTrack(
        baseUrl: String,
        path: String,
        tokenProvider: () -> String,
        expectedSha: String,
        target: File,
        downloadToken: String
    ): String {
        val cleanBase = baseUrl.trimEnd('/')
        if (cleanBase.isBlank() || path.isBlank()) return "failed_url"
        val fullUrl = "$cleanBase$path"
        val tmp = File(target.parentFile, "${target.name}.tmp")
        var lastError = "failed_network"
        repeat(3) { attempt ->
            try {
                val token = if (attempt == 0) {
                    downloadToken.ifBlank { tokenProvider() }
                } else {
                    tokenProvider().ifBlank { downloadToken }
                }
                val requestBuilder = Request.Builder().url(fullUrl).get()
                if (token.isNotBlank()) requestBuilder.header("x-pairing-token", token)
                httpClient.newCall(requestBuilder.build()).execute().use { response ->
                    if (!response.isSuccessful) {
                        lastError = "failed_http_${response.code}"
                        Log.w(TAG, "Download failed HTTP ${response.code} for $path (attempt ${attempt + 1})")
                        return@use
                    }
                    val bytes = response.body?.bytes() ?: run {
                        lastError = "failed_empty"
                        return@use
                    }
                    if (bytes.isEmpty()) {
                        lastError = "failed_empty"
                        return@use
                    }
                    val actualSha = MessageDigest.getInstance("SHA-256")
                        .digest(bytes)
                        .joinToString("") { "%02x".format(it) }
                    if (!actualSha.equals(expectedSha, ignoreCase = true)) {
                        lastError = "failed_sha"
                        Log.w(TAG, "SHA mismatch for $path")
                        return@use
                    }
                    tmp.writeBytes(bytes)
                    if (target.exists()) target.delete()
                    if (tmp.renameTo(target)) {
                        Log.i(TAG, "Downloaded custom greeting ${target.name} (${bytes.size} bytes)")
                        return "downloaded"
                    }
                    lastError = "failed_write"
                }
            } catch (e: Exception) {
                lastError = "failed_network"
                Log.w(TAG, "Error downloading $path: ${e.message}")
            } finally {
                if (tmp.exists()) tmp.delete()
            }
            if (attempt < 2) {
                try { Thread.sleep(1200L) } catch (_: InterruptedException) {}
            }
        }
        return lastError
    }

    @Synchronized
    fun decodeSelectionToPcm16kMono(context: Context, selection: GreetingSelection): ByteArray {
        if (cachedKey == selection.cacheKey) {
            cachedPcm?.let { return it }
        }
        val custom = selection.customFile
        if (selection.customRequired) {
            check(custom != null && custom.isFile && custom.length() > 0L) {
                "El audio personalizado no está descargado"
            }
            try {
                val extractor = MediaExtractor()
                val pcm = try {
                    extractor.setDataSource(custom.absolutePath)
                    decodeExtractorToPcm16kMono(extractor)
                } catch (error: Exception) {
                    try { extractor.release() } catch (_: Exception) {}
                    throw error
                }
                check(pcm.isNotEmpty()) { "El audio personalizado no contiene audio decodificable" }
                cachedKey = selection.cacheKey
                cachedPcm = pcm
                return pcm
            } catch (e: Exception) {
                throw IllegalStateException("Falló la decodificación del audio personalizado: ${e.message}", e)
            }
        }
        return decodeRawToPcm16kMono(context, selection.resId)
    }

    @Synchronized
    fun decodeRawToPcm16kMono(context: Context, resId: Int): ByteArray {
        val rawKey = "raw:${resId}"
        if (cachedKey == rawKey) {
            cachedPcm?.let { return it }
        }
        val afd = context.resources.openRawResourceFd(resId)
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            val pcm = decodeExtractorToPcm16kMono(extractor)
            cachedKey = rawKey
            cachedPcm = pcm
            return pcm
        } finally {
            try { afd.close() } catch (_: Exception) {}
        }
    }

    private fun decodeExtractorToPcm16kMono(extractor: MediaExtractor): ByteArray {
        var codec: MediaCodec? = null
        try {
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

            return toMono16k(rawPcm.toByteArray(), sampleRate, channelCount)
        } finally {
            try { codec?.stop() } catch (_: Exception) {}
            try { codec?.release() } catch (_: Exception) {}
            try { extractor.release() } catch (_: Exception) {}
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
