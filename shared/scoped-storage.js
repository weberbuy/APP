/**
 * Weber Workspace · 跨 App 共用命名空間本地儲存模組 (shared/scoped-storage.js)
 *
 * Why: 全站部署於同一個 Origin (app.weberbuy.workers.dev)，共享同一份 localStorage。
 *      透過強制前綴命名空間 (Scoped Prefix) + try/catch 防護 + 舊鍵無痛遷移，
 *      徹底避免不同 App 之間互相覆蓋設定、帳號或加密鎖清理誤傷其他 App。
 */
(function (global) {
  'use strict';

  function safeGet(key, fallback) {
    var defaultVal = fallback === undefined ? '' : fallback;
    try {
      var val = global.localStorage.getItem(key);
      return val === null ? defaultVal : val;
    } catch (e) {
      return defaultVal;
    }
  }

  function safeGetRaw(key) {
    try {
      return global.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function safeSet(key, value) {
    try {
      global.localStorage.setItem(key, String(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  function safeRemove(key) {
    try {
      global.localStorage.removeItem(key);
      return true;
    } catch (e) {
      return false;
    }
  }

  function createScopedStorage(prefix) {
    var ns = String(prefix || '');
    return {
      prefix: ns,
      key: function (name) {
        return ns + name;
      },
      get: function (name, fallback) {
        return safeGet(ns + name, fallback);
      },
      set: function (name, value) {
        return safeSet(ns + name, value);
      },
      remove: function (name) {
        return safeRemove(ns + name);
      },
      /**
       * 優先讀取專屬前綴鍵；僅當專屬鍵從未建立 (=== null) 時，
       * 依序嘗試從 legacyKeys 向下相容遷移並寫入專屬鍵（不刪除舊鍵，避免影響其他尚未升級的 App）。
       */
      getWithLegacy: function (name, legacyKeys, fallback, opts) {
        var defaultVal = fallback === undefined ? '' : fallback;
        var shouldMigrate = !(opts && opts.migrate === false);
        var scopedKey = ns + name;
        var current = safeGetRaw(scopedKey);
        if (current !== null) {
          return current;
        }
        var list = Array.isArray(legacyKeys) ? legacyKeys : (legacyKeys ? [legacyKeys] : []);
        for (var i = 0; i < list.length; i++) {
          var legacyVal = safeGetRaw(list[i]);
          if (legacyVal !== null && legacyVal !== '') {
            if (shouldMigrate) {
              safeSet(scopedKey, legacyVal);
            }
            return legacyVal;
          }
        }
        return defaultVal;
      }
    };
  }

  global.WeberStorage = {
    safeGet: safeGet,
    safeGetRaw: safeGetRaw,
    safeSet: safeSet,
    safeRemove: safeRemove,
    createScopedStorage: createScopedStorage
  };
})(typeof window !== 'undefined' ? window : globalThis);
