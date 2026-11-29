package top.artai.connect

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import org.json.JSONObject

class ArtaiConnectModule : Module() {
  private var process: Process? = null
  private var writer: java.io.BufferedWriter? = null
  private var reader: java.io.BufferedReader? = null

  @Synchronized private fun close() {
    writer?.close()
    process?.destroy()
    process = null
    writer = null
    reader = null
  }

  private fun send(command: JSONObject) {
    val out = checkNotNull(writer)
    out.write(command.toString())
    out.newLine()
    out.flush()
  }

  @Synchronized private fun pair(token: String, id: String): String {
    try {
      if (process?.isAlive != true) {
        val directory = checkNotNull(appContext.reactContext).applicationInfo.nativeLibraryDir
        val child = ProcessBuilder(File(directory, "libartai_connect.so").absolutePath, "mobile").start()
        process = child
        writer = child.outputStream.bufferedWriter()
        reader = child.inputStream.bufferedReader()
        send(JSONObject().put("token", token))
      } else {
        send(JSONObject().put("op", "refresh").put("token", token))
      }
      send(JSONObject().put("op", "pair").put("id", id))
      val event = JSONObject(checkNotNull(reader?.readLine()))
      check(event.optString("op") == "paired" && event.optString("id") == id)
      return event.getString("url")
    } catch (e: Exception) {
      close()
      throw e
    }
  }

  override fun definition() = ModuleDefinition {
    Name("ArtaiConnect")
    AsyncFunction("pair") { token: String, id: String -> pair(token, id) }
    AsyncFunction("refresh") { token: String -> synchronized(this@ArtaiConnectModule) { if (process?.isAlive == true) send(JSONObject().put("op", "refresh").put("token", token)) } }
    AsyncFunction("disconnect") { close() }
    OnDestroy { close() }
  }
}
