package com.example.communicationassistant

import android.content.SharedPreferences
import java.net.URI

/** ビルドごとの既定の接続先。release は本番、debug は local.properties の serverUrl（未指定なら本番）。 */
internal val DEFAULT_SERVER_URL: String = BuildConfig.SERVER_URL

/** 設定画面から接続先を変更できるのは debug ビルドだけ。 */
internal val SERVER_URL_EDITABLE: Boolean = BuildConfig.DEBUG

private const val KEY_SERVER_URL = "server_url"

/**
 * 入力された接続先を正規化する。空欄は既定に戻す指定として "" を返し、
 * http(s) 以外・ホストなし・クエリやフラグメント付きは null を返す。
 */
internal fun normalizeServerUrl(input: String): String? {
    val trimmed = input.trim().trimEnd('/')
    if (trimmed.isEmpty()) return ""
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    if (uri.scheme?.lowercase() !in setOf("http", "https") || uri.host.isNullOrEmpty()) return null
    if (uri.rawQuery != null || uri.rawFragment != null) return null
    return trimmed
}

/** 設定画面で入力した接続先を端末内に保存する。コードやビルド設定には含めない。 */
internal class ServerUrlStore(
    private val prefs: SharedPreferences,
    private val defaultUrl: String = DEFAULT_SERVER_URL,
    private val editable: Boolean = SERVER_URL_EDITABLE,
) {
    val current: String
        get() = prefs.getString(KEY_SERVER_URL, null)?.takeIf { editable } ?: defaultUrl

    /** 保存後の接続先を返す。不正な URL・変更不可のビルドでは null。 */
    fun update(input: String): String? {
        if (!editable) return null
        val normalized = normalizeServerUrl(input) ?: return null
        if (normalized.isEmpty() || normalized == defaultUrl) {
            prefs.edit().remove(KEY_SERVER_URL).apply()
        } else {
            prefs.edit().putString(KEY_SERVER_URL, normalized).apply()
        }
        return current
    }
}
