package com.voipvc.bridge

import android.content.AttributionSource
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Binder
import android.os.Build
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Process
import android.telecom.TelecomManager
import android.util.Log
import androidx.annotation.Keep
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Private Shizuku UserService. The ordinary APK never receives a general shell API.
 * Only this APK's UID may request a downlink pipe, and only while a phone call exists.
 */
@Keep
class DownlinkCaptureService @Keep constructor(private val context: Context) : Binder() {
    init {
        Log.i("BuzonCapture", "UserService constructed with Shizuku context uid=${Process.myUid()}")
    }

    @Keep
    constructor() : this(systemContext())

    companion object {
        const val DESCRIPTOR = "com.voipvc.bridge.DownlinkCapture"
        const val OPEN = FIRST_CALL_TRANSACTION
        const val STOP = FIRST_CALL_TRANSACTION + 1
        const val PLAY_UPLINK = FIRST_CALL_TRANSACTION + 2
        const val STOP_UPLINK = FIRST_CALL_TRANSACTION + 3
        private const val DESTROY = 16777115

        private fun systemContext(): Context {
            val activityThread = Class.forName("android.app.ActivityThread")
            val systemThread = activityThread.getMethod("systemMain").invoke(null)
            return activityThread.getMethod("getSystemContext").invoke(systemThread) as Context
        }
    }
    private val running = AtomicBoolean(false)
    private val uplinkRunning = AtomicBoolean(false)
    private var recorder: AudioRecord? = null
    private var output: ParcelFileDescriptor? = null
    private var uplinkTrack: AudioTrack? = null

    private fun enforceOwner() {
        val uid = getCallingUid()
        val ownerUid = try {
            context.packageManager.getApplicationInfo("com.voipvc.bridge", 0).uid
        } catch (_: Exception) {
            throw SecurityException("Could not verify owning APK UID")
        }
        if (uid != ownerUid) {
            throw SecurityException("Only the owning APK may capture call audio (caller=$uid owner=$ownerUid)")
        }
    }

    override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
        if (code == INTERFACE_TRANSACTION) {
            reply?.writeString(DESCRIPTOR)
            return true
        }
        if (code == DESTROY) {
            if (getCallingUid() !in setOf(0, 2000)) enforceOwner()
            stopCapture()
            stopUplink()
            reply?.writeNoException()
            Thread { Thread.sleep(100); kotlin.system.exitProcess(0) }.start()
            return true
        }
        data.enforceInterface(DESCRIPTOR)
        enforceOwner()
        return when (code) {
            OPEN -> {
                val identity = clearCallingIdentity()
                try {
                    val fd = openCapture()
                    reply?.writeNoException()
                    reply?.writeInt(1)
                    fd.writeToParcel(reply!!, android.os.Parcelable.PARCELABLE_WRITE_RETURN_VALUE)
                } catch (e: Exception) {
                    Log.e("BuzonCapture", "Failed to open downlink", e)
                    throw e
                } finally { restoreCallingIdentity(identity) }
                true
            }
            STOP -> {
                val identity = clearCallingIdentity()
                try { stopCapture() } finally { restoreCallingIdentity(identity) }
                reply?.writeNoException()
                true
            }
            PLAY_UPLINK -> {
                val fd = data.readFileDescriptor() ?: throw IllegalArgumentException("Audio ausente")
                val size = data.readInt()
                check(size in 1..(16 * 1024 * 1024)) { "Tamaño de audio inválido: $size" }
                val pcm = ByteArray(size)
                ParcelFileDescriptor.AutoCloseInputStream(fd).use { input ->
                    var offset = 0
                    while (offset < size) {
                        val read = input.read(pcm, offset, size - offset)
                        if (read <= 0) break
                        offset += read
                    }
                    check(offset == size) { "Audio incompleto ($offset/$size)" }
                }
                val identity = clearCallingIdentity()
                try {
                    val routed = playUplink(pcm)
                    reply?.writeNoException()
                    reply?.writeInt(if (routed) 1 else 0)
                } finally {
                    restoreCallingIdentity(identity)
                }
                true
            }
            STOP_UPLINK -> {
                val identity = clearCallingIdentity()
                try { stopUplink() } finally { restoreCallingIdentity(identity) }
                reply?.writeNoException()
                true
            }
            else -> super.onTransact(code, data, reply, flags)
        }
    }

    @Synchronized
    private fun playUplink(pcm: ByteArray): Boolean {
        check(pcm.isNotEmpty()) { "Audio de saludo vacío" }
        val shellContext = shellContext()
        val telecom = TelecomManager::class.java.getConstructor(Context::class.java)
            .newInstance(shellContext)
        check(telecom.isInCall) { "No hay llamada celular activa" }
        val manager = shellContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val telephony = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            .firstOrNull { it.type == AudioDeviceInfo.TYPE_TELEPHONY }
            ?: throw IllegalStateException("No se encontró la salida telefónica")
        stopUplink()
        val minBuf = AudioTrack.getMinBufferSize(
            16000,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        check(minBuf > 0) { "Formato de audio de salida no soportado" }
        val builder = AudioTrack.Builder()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setContext(shellContext)
        }
        val track = builder
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(16000)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build()
            )
            .setBufferSizeInBytes(maxOf(minBuf * 2, 6400))
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        try {
            check(track.state == AudioTrack.STATE_INITIALIZED) { "AudioTrack no inició" }
            check(track.setPreferredDevice(telephony)) { "Android rechazó la ruta telefónica" }
            uplinkTrack = track
            uplinkRunning.set(true)
            track.play()
            val probeBytes = minOf(pcm.size, 6400)
            val writtenProbe = track.write(pcm, 0, probeBytes)
            check(writtenProbe >= 0) { "Error al escribir audio al uplink ($writtenProbe)" }
            Thread.sleep(200)
            val actualType = track.routedDevice?.type
            val routed = actualType == AudioDeviceInfo.TYPE_TELEPHONY
            if (!routed) {
                Log.w("BuzonCapture", "Greeting was not routed to telephony uplink (routedDeviceType=$actualType)")
                stopUplink()
                throw IllegalStateException("Android enrutó a device=$actualType en lugar de TYPE_TELEPHONY")
            }
            Thread({
                try {
                    var offset = writtenProbe
                    while (offset < pcm.size && uplinkRunning.get() && uplinkTrack === track) {
                        val chunk = minOf(3200, pcm.size - offset)
                        val written = track.write(pcm, offset, chunk)
                        if (written <= 0) break
                        offset += written
                    }
                } catch (e: Exception) {
                    Log.w("BuzonCapture", "Uplink playback ended: ${e.javaClass.simpleName}")
                } finally {
                    synchronized(this) { if (uplinkTrack === track) stopUplink() }
                }
            }, "buzon-uplink").start()
            return true
        } catch (error: Throwable) {
            uplinkRunning.set(false)
            if (uplinkTrack === track) uplinkTrack = null
            try { track.stop() } catch (_: Exception) {}
            try { track.release() } catch (_: Exception) {}
            throw error
        }
    }

    @Synchronized
    private fun stopUplink() {
        uplinkRunning.set(false)
        val track = uplinkTrack
        uplinkTrack = null
        try { track?.stop() } catch (_: Exception) {}
        try { track?.release() } catch (_: Exception) {}
    }

    private fun shellContext(): Context {
        val shellBase = context.createPackageContext("com.android.shell", 0)
        return object : ContextWrapper(shellBase) {
            override fun getPackageName(): String = "com.android.shell"
            override fun getApplicationContext(): Context = this
            override fun getOpPackageName(): String = "com.android.shell"
            @androidx.annotation.RequiresApi(Build.VERSION_CODES.S)
            override fun getAttributionSource(): AttributionSource =
                AttributionSource.Builder(Process.myUid()).setPackageName("com.android.shell").build()
        }
    }

    @Synchronized
    private fun openCapture(): ParcelFileDescriptor {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            throw IllegalStateException("La captura de buzón requiere Android 12 o superior")
        }
        val shellContext = shellContext()
        // UserServices run outside an APK process. The cached system manager uses
        // package android; construct one with the actual shell context instead.
        // Fail closed if this platform constructor or call-state query is unavailable.
        val telecom = TelecomManager::class.java.getConstructor(Context::class.java)
            .newInstance(shellContext)
        val inCall = try {
            telecom.isInCall
        } catch (error: SecurityException) {
            throw SecurityException("Android no autorizó consultar la llamada activa", error)
        }
        check(inCall) { "No hay llamada celular activa" }
        stopCapture()
        val minimum = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT)
        check(minimum > 0) { "Formato de audio no soportado" }
        val record = try {
            AudioRecord.Builder().setContext(shellContext)
                .setAudioSource(MediaRecorder.AudioSource.VOICE_DOWNLINK)
                .setAudioFormat(AudioFormat.Builder().setSampleRate(16000)
                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(maxOf(minimum * 2, 6400)).build()
        } catch (error: SecurityException) {
            throw SecurityException("Android no autorizó capturar audio de la llamada", error)
        }
        try {
            check(record.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord no inició" }
            record.startRecording()
            check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Captura bloqueada por Android" }
            val pipe = ParcelFileDescriptor.createPipe()
            recorder = record
            output = pipe[1]
            running.set(true)
            Thread({
                try {
                    ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]).use { stream ->
                        val buffer = ByteArray(640)
                        while (running.get() && recorder === record) {
                            val count = record.read(buffer, 0, buffer.size)
                            check(count > 0) { "Error al leer audio: $count" }
                            stream.write(buffer, 0, count)
                        }
                    }
                } catch (e: Exception) {
                    Log.w("BuzonCapture", "Downlink pipe ended: ${e.javaClass.simpleName}")
                } finally {
                    synchronized(this) { if (recorder === record) stopCapture() }
                }
            }, "buzon-downlink").start()
            Log.i("BuzonCapture", "VOICE_DOWNLINK capture opened at 16000 Hz")
            return pipe[0]
        } catch (e: Exception) {
            record.release()
            throw e
        }
    }

    @Synchronized
    private fun stopCapture() {
        running.set(false)
        try { output?.close() } catch (_: Exception) {}
        output = null
        val record = recorder
        recorder = null
        try { record?.stop() } catch (_: Exception) {}
        try { record?.release() } catch (_: Exception) {}
    }
}
