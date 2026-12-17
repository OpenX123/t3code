package top.artai.connect

import android.content.Context
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.net.URI
import org.json.JSONObject

class ArtaiConnectModule : Module() {
  private class PairRefused(code: String) : Exception("artai:$code")
  private var process: Process? = null
  private var writer: java.io.BufferedWriter? = null
  private var reader: java.io.BufferedReader? = null
  private var owner = ""
  private var activeToken = ""
  private var routeGeneration = 0
  private val context get() = checkNotNull(appContext.reactContext)
  private val preferences get() = context.getSharedPreferences("artai-device-routes", Context.MODE_PRIVATE)

  private val bindings get() = context.getSharedPreferences("artai-device-environments", Context.MODE_PRIVATE)
  private val state get() = context.getSharedPreferences("artai-connect-state", Context.MODE_PRIVATE)

  @Synchronized private fun close() {
    process?.destroy()
    runCatching { writer?.close() }
    runCatching { reader?.close() }
    process = null
    writer = null
    reader = null
    activeToken = ""
  }

  private fun send(command: JSONObject) {
    val out = checkNotNull(writer)
    out.write(command.toString())
    out.newLine()
    out.flush()
  }

  private fun routes() = JSONObject(preferences.getString(owner, "{}") ?: "{}")

  private fun spawn(token: String, saved: JSONObject) {
    close()
    val binary = File(context.applicationInfo.nativeLibraryDir, "libartai_connect.so")
    val child = ProcessBuilder(binary.absolutePath, "mobile").start()
    process = child
    routeGeneration++
    writer = child.outputStream.bufferedWriter()
    reader = child.inputStream.bufferedReader()
    send(JSONObject().put("token", token).put("routes", saved))
    activeToken = token
  }

  // 冷启动时 SSO 刷新还要一次网络往返。先按上次账号恢复本地端口，
  // 转发进程会等 refresh 送来新凭据再连接中继，App 不会因端口未监听而进入退避。
  @Synchronized private fun prestart() {
    if (process?.isAlive == true) return
    val account = state.getString("owner", "") ?: ""
    if (account.isBlank()) return
    owner = account
    val saved = routes()
    if (saved.length() > 0) spawn("", saved)
  }

  @Synchronized private fun connect(token: String, pairing: Boolean) {
    val claims = Base64.decode(token.split('.')[1], Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    val account = JSONObject(String(claims, Charsets.UTF_8)).getString("sub")
    require(account.isNotBlank())
    if (owner != account) {
      close()
      owner = account
      state.edit().putString("owner", account).apply()
    }
    if (process?.isAlive == true) {
      if (token != activeToken) send(JSONObject().put("op", "refresh").put("token", token))
    } else {
      val saved = routes()
      if (!pairing && saved.length() == 0) return
      spawn(token, saved)
    }
    activeToken = token
  }

  @Synchronized private fun pair(token: String, id: String): String {
    try {
      connect(token, true)
      send(JSONObject().put("op", "pair").put("id", id))
      var event = JSONObject(checkNotNull(reader?.readLine()))
      // 冷启动会先收到每个已保存端口的恢复结果，再收到当前请求的配对回复。
      while (event.optString("op") in setOf("listening", "route-unavailable")) {
        event = JSONObject(checkNotNull(reader?.readLine()))
      }
      if (event.optString("op") == "error" && event.optString("id") == id) {
        throw PairRefused(event.optString("code", "pair-unavailable"))
      }
      check(event.optString("op") == "paired" && event.optString("id") == id)
      val url = event.getString("url")
      val port = URI(url).port
      require(port in 1024..65535)
      check(preferences.edit().putString(owner, routes().put(id, port).toString()).commit())
      return url
    } catch (e: PairRefused) {
      // 单台目标拒绝配对时，其他设备仍在同一进程内转发会话。
      throw e
    } catch (e: Exception) {
      close()
      throw e
    }
  }

  @Synchronized private fun routePort(token: String, id: String): Int {
    connect(token, false)
    return routes().optInt(id, 0)
  }

  @Synchronized private fun forgetRoute(token: String, id: String) {
    connect(token, false)
    val saved = routes()
    bindings.edit().remove("$owner:$id").apply()
    if (!saved.has(id)) return
    if (process?.isAlive == true) send(JSONObject().put("op", "forget").put("id", id))
    saved.remove(id)
    check(preferences.edit().putString(owner, saved.toString()).commit())
  }

  @Synchronized private fun stopRoutes(): List<Int> {
    close()
    return preferences.all.values.filterIsInstance<String>().flatMap { raw ->
      val saved = JSONObject(raw)
      saved.keys().asSequence().map { saved.getInt(it) }.toList()
    }.distinct()
  }

  @Synchronized private fun disconnect() {
    close()
    check(preferences.edit().clear().commit())
    check(state.edit().clear().commit())
    owner = ""
  }

  override fun definition() = ModuleDefinition {
    Name("ArtaiConnect")
    AsyncFunction("pair") { token: String, id: String -> pair(token, id) }
    AsyncFunction("refresh") { token: String -> connect(token, false) }
    AsyncFunction("prestart") { prestart() }
    AsyncFunction("routingState") { token: String ->
      synchronized(this@ArtaiConnectModule) {
        connect(token, false)
        mapOf("generation" to routeGeneration, "ids" to routes().keys().asSequence().toList())
      }
    }
    AsyncFunction("environmentId") { token: String, id: String ->
      synchronized(this@ArtaiConnectModule) { connect(token, false); bindings.getString("$owner:$id", null) }
    }
    AsyncFunction("bindEnvironment") { token: String, id: String, environment: String ->
      synchronized(this@ArtaiConnectModule) {
        connect(token, false)
        check(bindings.getString("$owner:$id", environment) == environment)
        check(bindings.edit().putString("$owner:$id", environment).commit())
      }
    }
    AsyncFunction("routePort") { token: String, id: String -> routePort(token, id) }
    AsyncFunction("forgetRoute") { token: String, id: String -> forgetRoute(token, id) }
    AsyncFunction("stopRoutes") { stopRoutes() }
    AsyncFunction("disconnect") { disconnect() }
    OnDestroy { close() }
  }
}
