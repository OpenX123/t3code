package top.artai.connect

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.net.URL
import java.security.MessageDigest

class ArtaiUpdateProvider : FileProvider()

class ArtaiUpdateModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ArtaiUpdate")
    AsyncFunction("install") { version: String, sha256: String, size: Double ->
      require(version.matches(Regex("[0-9]+\\.[0-9]+\\.[0-9]+")) && sha256.matches(Regex("[0-9a-f]{64}")))
      require(size > 0 && size <= Int.MAX_VALUE)
      val context = requireNotNull(appContext.reactContext)
      val activity = requireNotNull(appContext.currentActivity)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
        activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName)))
        return@AsyncFunction false
      }
      val dir = File(context.cacheDir, "artai-updates").apply { mkdirs() }
      val temp = File.createTempFile("partial-", ".download", dir)
      val apk = File(dir, "T3-Code.apk")
      try {
        val name = "T3-Code-$version-android-arm64.apk"
        val connection = URL("https://github.com/OpenX123/t3code/releases/download/artai-v$version/$name").openConnection()
        connection.connectTimeout = 20000
        connection.readTimeout = 60000
        val hash = MessageDigest.getInstance("SHA-256")
        var total = 0L
        connection.getInputStream().use { input ->
          temp.outputStream().use { out ->
            val buffer = ByteArray(65536)
            while (true) {
              val n = input.read(buffer)
              if (n < 0) break
              total += n
              check(total <= size.toLong()) { "安装包超过预计大小" }
              hash.update(buffer, 0, n)
              out.write(buffer, 0, n)
            }
          }
        }
        val actual = hash.digest().joinToString("") { "%02x".format(it) }
        check(total == size.toLong() && actual == sha256) { "安装包 SHA-256 校验失败" }
        check(temp.renameTo(apk)) { "无法保存安装包" }
        val uri = FileProvider.getUriForFile(context, context.packageName + ".artai-updates", apk)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(intent)
        true
      } finally {
        temp.delete()
      }
    }
  }
}
