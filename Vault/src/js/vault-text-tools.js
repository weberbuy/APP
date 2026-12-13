    // ============================================================
    // 📝 Weber Vault 文字檢視、線上編輯與內文搜尋引擎 (v1.4.0)
    // ============================================================
    const VAULT_TEXT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB 線上檢視／編輯／內文索引安全上限
    const VAULT_TEXT_PREVIEW_CAP = 256 * 1024;
    const VAULT_TEXT_EXT_RE = /\.(txt|md|markdown|json|csv|tsv|log|xml|yaml|yml|ini|conf|cfg|env|toml|js|mjs|cjs|ts|html|htm|css|py|sh|sql|notes)$/i;

    let _previewTextState = null;
    let _isContentSearchRunning = false;

    function isVaultTextFile(metadata) {
      if (!metadata) return false;
      const mime = String(metadata.mimeType || '').toLowerCase();
      const name = String(metadata.originalName || '');
      if (mime.startsWith('text/')) return true;
      if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript' ||
          mime === 'application/x-yaml' || mime === 'application/yaml' || mime === 'application/sql') {
        return true;
      }
      return VAULT_TEXT_EXT_RE.test(name);
    }

    function inferTextMimeType(fileName) {
      const name = String(fileName || '').toLowerCase();
      if (/\.md$|\.markdown$/.test(name)) return 'text/markdown;charset=utf-8';
      if (/\.json$/.test(name)) return 'application/json;charset=utf-8';
      if (/\.csv$/.test(name)) return 'text/csv;charset=utf-8';
      if (/\.tsv$/.test(name)) return 'text/tab-separated-values;charset=utf-8';
      if (/\.html?$|\.htm$/.test(name)) return 'text/html;charset=utf-8';
      if (/\.xml$/.test(name)) return 'application/xml;charset=utf-8';
      if (/\.ya?ml$/.test(name)) return 'text/yaml;charset=utf-8';
      return 'text/plain;charset=utf-8';
    }

    function sanitizeVaultTextFileName(rawName) {
      let clean = String(rawName || '').trim().replace(/[\\/:\x00-\x1f]/g, '_');
      if (!clean) {
        const d = new Date();
        const pad2 = n => String(n).padStart(2, '0');
        clean = `筆記-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.txt`;
      }
      if (!/\.[a-zA-Z0-9]{1,12}$/.test(clean)) {
        clean += '.txt';
      }
      return clean;
    }

    function cacheDecryptedTextIfEligible(fileName, metadata, plainBytes) {
      if (!fileName || !plainBytes || !isVaultTextFile(metadata)) return;
      if (plainBytes.byteLength > VAULT_TEXT_MAX_BYTES) return;
      try {
        const text = new TextDecoder().decode(plainBytes);
        _decryptedTextCache.set(fileName, {
          text,
          size: plainBytes.byteLength,
          sha256: (metadata && metadata.sha256) || ''
        });
      } catch (e) {}
    }

    function findTextMatchRanges(text, query) {
      const src = String(text || '');
      const q = String(query || '').trim();
      if (!src || !q) return [];
      const lowerSrc = src.toLowerCase();
      const lowerQ = q.toLowerCase();
      const qLen = lowerQ.length;
      const ranges = [];
      let pos = lowerSrc.indexOf(lowerQ);
      while (pos !== -1 && ranges.length < 2000) {
        ranges.push({ start: pos, end: pos + qLen });
        pos = lowerSrc.indexOf(lowerQ, pos + qLen);
      }
      return ranges;
    }

    function extractTextSearchSnippet(text, query, radius = 36) {
      const matches = findTextMatchRanges(text, query);
      if (!matches.length) return null;
      const src = String(text || '');
      const first = matches[0];
      const start = Math.max(0, first.start - radius);
      const end = Math.min(src.length, first.end + radius);
      const before = (start > 0 ? '...' : '') + src.slice(start, first.start).replace(/\s+/g, ' ');
      const match = src.slice(first.start, first.end).replace(/\s+/g, ' ');
      const after = src.slice(first.end, end).replace(/\s+/g, ' ') + (end < src.length ? '...' : '');
      return { count: matches.length, before, match, after };
    }

    function clearVaultCustomHighlights() {
      if (typeof CSS !== 'undefined' && CSS.highlights) {
        try {
          CSS.highlights.delete('vault-search-matches');
          CSS.highlights.delete('vault-search-current');
        } catch (e) {}
      }
    }

    function updatePreviewEditorUI() {
      const toolbar = document.getElementById('previewTextToolbar');
      const metaRow = document.getElementById('previewMetaEditRow');
      const viewBtn = document.getElementById('previewModeViewBtn');
      const editBtn = document.getElementById('previewModeEditBtn');
      const dirtyBadge = document.getElementById('previewDirtyBadge');
      const statsEl = document.getElementById('previewTextStats');
      const saveCloudBtn = document.getElementById('previewSaveCloudBtn');
      const saveLocalBtn = document.getElementById('previewSaveLocalBtn');
      const dlBtn = document.getElementById('previewDownloadBtn');

      const st = _previewTextState;
      const isText = Boolean(st && st.isText);

      if (toolbar) toolbar.classList.toggle('hidden', !isText);
      if (!isText) {
        if (saveCloudBtn) saveCloudBtn.classList.add('hidden');
        if (saveLocalBtn) saveLocalBtn.classList.add('hidden');
        if (dlBtn) dlBtn.classList.remove('hidden');
        return;
      }

      const inEdit = Boolean(st.editMode && !st.readOnlyLarge);
      if (metaRow) metaRow.classList.toggle('hidden', !inEdit);
      if (saveCloudBtn) saveCloudBtn.classList.toggle('hidden', !inEdit);
      if (saveLocalBtn) saveLocalBtn.classList.toggle('hidden', !inEdit);
      if (dlBtn) dlBtn.classList.toggle('hidden', Boolean(st.isNew));

      if (viewBtn) {
        viewBtn.setAttribute('aria-pressed', String(!inEdit));
        viewBtn.className = !inEdit
          ? 'px-2.5 py-1 rounded-lg text-[11px] font-bold bg-indigo-600 text-white shadow-2xs transition-all'
          : 'px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 transition-all';
      }
      if (editBtn) {
        editBtn.setAttribute('aria-pressed', String(inEdit));
        editBtn.disabled = Boolean(st.readOnlyLarge);
        editBtn.className = inEdit
          ? 'px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 text-white shadow-2xs transition-all'
          : 'px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 transition-all disabled:opacity-40';
      }
      if (dirtyBadge) {
        dirtyBadge.classList.toggle('hidden', !st.dirty);
      }
      if (statsEl) {
        const txt = st.currentText || '';
        const lines = txt ? txt.split('\n').length : 0;
        statsEl.textContent = `${txt.length} 字元 · ${lines} 行`;
      }
    }

    function renderPreviewTextWorkspace() {
      const body = document.getElementById('previewBody');
      const st = _previewTextState;
      if (!body || !st || !st.isText) return;

      body.className = 'flex-1 overflow-auto my-3 flex flex-col bg-slate-950/5 dark:bg-slate-950 rounded-2xl p-3 min-h-[240px]';

      if (st.readOnlyLarge) {
        body.innerHTML = `
          <div class="mb-2 px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
            ⚠️ 檔案超過 2 MB，為確保效能僅顯示前 256 KB 唯讀預覽並停用線上編輯（可點下方「下載原始檔案」取得完整內容）。
          </div>
          <pre id="previewTextPre" class="w-full flex-1 min-h-[220px] max-h-[55dvh] overflow-auto text-xs sm:text-sm font-mono p-4 bg-slate-900 text-slate-100 rounded-xl whitespace-pre-wrap break-words leading-relaxed"></pre>
        `;
        const pre = document.getElementById('previewTextPre');
        if (pre) pre.textContent = st.currentText || '';
      } else if (st.editMode) {
        body.innerHTML = `
          <textarea id="previewTextArea" oninput="handlePreviewTextInput()" placeholder="在此輸入或編輯純文字內容（支援 .txt / .md / .json 等，儲存時全程於瀏覽器端 AES-256-GCM 零知識加密）..." class="w-full flex-1 h-[48dvh] min-h-[240px] text-xs sm:text-sm font-mono p-3.5 sm:p-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500 resize-none leading-relaxed"></textarea>
        `;
        const ta = document.getElementById('previewTextArea');
        if (ta) ta.value = st.currentText || '';
      } else {
        body.innerHTML = `
          <pre id="previewTextPre" class="w-full flex-1 min-h-[240px] max-h-[55dvh] overflow-auto text-xs sm:text-sm font-mono p-3.5 sm:p-4 bg-slate-900 text-slate-100 rounded-xl whitespace-pre-wrap break-words leading-relaxed"></pre>
        `;
        const pre = document.getElementById('previewTextPre');
        if (pre) pre.textContent = st.currentText || '';
      }

      updatePreviewEditorUI();
      const searchInput = document.getElementById('previewTextSearchInput');
      if (searchInput && searchInput.value.trim()) {
        runPreviewTextSearch(false);
      } else {
        clearVaultCustomHighlights();
        const countEl = document.getElementById('previewSearchCount');
        if (countEl) countEl.textContent = '';
      }
    }

    function handlePreviewTextInput() {
      if (!_previewTextState || !_previewTextState.isText) return;
      const ta = document.getElementById('previewTextArea');
      if (ta) _previewTextState.currentText = ta.value;
      _previewTextState.dirty = (_previewTextState.currentText !== _previewTextState.originalText) || _previewTextState.isNew;
      updatePreviewEditorUI();
      const searchInput = document.getElementById('previewTextSearchInput');
      if (searchInput && searchInput.value.trim()) {
        runPreviewTextSearch(false);
      }
    }

    function handlePreviewMetaInput() {
      if (!_previewTextState || !_previewTextState.isText) return;
      _previewTextState.dirty = true;
      updatePreviewEditorUI();
    }

    function switchPreviewTextMode(editMode) {
      if (!_previewTextState || !_previewTextState.isText) return;
      if (editMode && _previewTextState.readOnlyLarge) {
        showToast('⚠️ 檔案超過 2 MB，僅供唯讀預覽與下載', 'error');
        return;
      }
      if (_previewTextState.editMode && !editMode) {
        const ta = document.getElementById('previewTextArea');
        if (ta) _previewTextState.currentText = ta.value;
      }
      _previewTextState.editMode = Boolean(editMode);
      renderPreviewTextWorkspace();
      if (_previewTextState.editMode) {
        const ta = document.getElementById('previewTextArea');
        if (ta) ta.focus();
      }
    }

    function applyPreviewSearchMatchVisuals(jumpToActive) {
      const st = _previewTextState;
      if (!st || !st.isText) return;
      const countEl = document.getElementById('previewSearchCount');
      const matches = st.matches || [];
      const activeIdx = st.activeMatchIdx;
      const query = (document.getElementById('previewTextSearchInput')?.value || '').trim();

      if (countEl) {
        countEl.textContent = matches.length
          ? `${activeIdx + 1} / ${matches.length}`
          : (query ? '0 筆' : '');
      }

      if (st.editMode) {
        clearVaultCustomHighlights();
        const ta = document.getElementById('previewTextArea');
        if (jumpToActive && ta && activeIdx >= 0 && matches[activeIdx]) {
          const m = matches[activeIdx];
          ta.focus();
          ta.setSelectionRange(m.start, m.end);
          const beforeText = (ta.value || '').slice(0, m.start);
          const lineIdx = beforeText.split('\n').length - 1;
          const totalLines = Math.max(1, (ta.value || '').split('\n').length);
          const targetTop = Math.max(0, Math.round((lineIdx / totalLines) * ta.scrollHeight - ta.clientHeight * 0.35));
          ta.scrollTop = targetTop;
        }
        return;
      }

      const pre = document.getElementById('previewTextPre');
      if (!pre) return;
      const src = st.currentText || '';
      clearVaultCustomHighlights();

      if (!matches.length) {
        pre.textContent = src;
        return;
      }

      if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined' && typeof Range !== 'undefined') {
        pre.textContent = src;
        const textNode = pre.firstChild;
        if (textNode && textNode.nodeType === 3) {
          const allRanges = [];
          for (const m of matches) {
            const r = new Range();
            r.setStart(textNode, m.start);
            r.setEnd(textNode, m.end);
            allRanges.push(r);
          }
          const allHl = new Highlight(...allRanges);
          allHl.priority = 0;
          CSS.highlights.set('vault-search-matches', allHl);

          if (activeIdx >= 0 && allRanges[activeIdx]) {
            const curHl = new Highlight(allRanges[activeIdx]);
            curHl.priority = 1;
            CSS.highlights.set('vault-search-current', curHl);

            if (jumpToActive && typeof allRanges[activeIdx].getBoundingClientRect === 'function') {
              const rRect = allRanges[activeIdx].getBoundingClientRect();
              const pRect = pre.getBoundingClientRect();
              if (rRect && pRect && pRect.height > 0) {
                const relTop = rRect.top - pRect.top + pre.scrollTop;
                pre.scrollTop = Math.max(0, Math.round(relTop - pre.clientHeight * 0.38));
              }
            }
          }
          return;
        }
      }

      // 舊版瀏覽器無 CSS Custom Highlight API 時以純 DOM TextNode + <mark> 呈現，絕不使用 innerHTML
      const frag = document.createDocumentFragment();
      let cursor = 0;
      let activeMarkEl = null;
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (m.start > cursor) {
          frag.append(document.createTextNode(src.slice(cursor, m.start)));
        }
        const mark = document.createElement('mark');
        mark.className = i === activeIdx ? 'vault-search-mark is-current rounded px-0.5' : 'vault-search-mark rounded px-0.5';
        mark.textContent = src.slice(m.start, m.end);
        if (i === activeIdx) activeMarkEl = mark;
        frag.append(mark);
        cursor = m.end;
      }
      if (cursor < src.length) {
        frag.append(document.createTextNode(src.slice(cursor)));
      }
      pre.replaceChildren(frag);
      if (jumpToActive && activeMarkEl && typeof activeMarkEl.scrollIntoView === 'function') {
        activeMarkEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }

    function runPreviewTextSearch(jumpToFirst = false) {
      if (!_previewTextState || !_previewTextState.isText) return;
      const input = document.getElementById('previewTextSearchInput');
      const q = (input ? input.value : '').trim();
      const ta = document.getElementById('previewTextArea');
      if (_previewTextState.editMode && ta) {
        _previewTextState.currentText = ta.value;
      }
      const matches = findTextMatchRanges(_previewTextState.currentText, q);
      _previewTextState.matches = matches;
      if (!matches.length) {
        _previewTextState.activeMatchIdx = -1;
      } else if (jumpToFirst || _previewTextState.activeMatchIdx < 0 || _previewTextState.activeMatchIdx >= matches.length) {
        _previewTextState.activeMatchIdx = 0;
      }
      applyPreviewSearchMatchVisuals(Boolean(jumpToFirst));
    }

    function stepPreviewSearchMatch(delta) {
      if (!_previewTextState || !_previewTextState.isText) return;
      if (!_previewTextState.matches || !_previewTextState.matches.length) {
        runPreviewTextSearch(true);
        return;
      }
      const len = _previewTextState.matches.length;
      const cur = _previewTextState.activeMatchIdx < 0 ? 0 : _previewTextState.activeMatchIdx;
      _previewTextState.activeMatchIdx = (cur + delta + len) % len;
      applyPreviewSearchMatchVisuals(true);
    }

    function handlePreviewSearchKeydown(e) {
      if (!e || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        stepPreviewSearchMatch(e.shiftKey ? -1 : 1);
      }
    }

    function populatePreviewMetaInputs(metadata, folderPath) {
      const nameIn = document.getElementById('previewFileNameInput');
      const catSel = document.getElementById('previewCategorySelect');
      const noteIn = document.getElementById('previewNoteInput');
      const folderChip = document.getElementById('previewFolderChip');
      if (nameIn) nameIn.value = (metadata && metadata.originalName) || 'note.txt';
      if (catSel) catSel.value = (metadata && metadata.category) || 'general';
      if (noteIn) noteIn.value = (metadata && metadata.note) || '';
      if (folderChip) {
        const cleanFolder = normalizeVaultFolderPath(folderPath);
        folderChip.textContent = cleanFolder ? `📁 ${cleanFolder}` : '🏠 根目錄';
      }
    }

    function openPreviewModal(metadata, plainBytes, opts = {}) {
      closePreviewModal(true);
      const modal = document.getElementById('previewModal');
      const title = document.getElementById('previewTitle');
      const subtitle = document.getElementById('previewSubtitle');
      const body = document.getElementById('previewBody');
      const dlBtn = document.getElementById('previewDownloadBtn');

      if (title) title.textContent = `👁️ ${metadata.originalName} (${formatBytes(metadata.originalSize)})`;
      if (subtitle) subtitle.textContent = 'AES-GCM 與 SHA-256 完整性驗證通過（僅駐留記憶體）';

      const blob = new Blob([plainBytes], { type: metadata.mimeType || 'application/octet-stream' });
      _activePreviewUrl = URL.createObjectURL(blob);
      if (dlBtn) {
        dlBtn.onclick = () => triggerBrowserDownload(plainBytes, metadata.originalName, metadata.mimeType);
      }

      const mime = (metadata.mimeType || '').toLowerCase();
      if (mime.startsWith('image/')) {
        _previewTextState = null;
        updatePreviewEditorUI();
        body.className = 'flex-1 overflow-auto my-4 flex items-center justify-center bg-slate-950/5 dark:bg-slate-950 rounded-2xl p-4 min-h-[280px]';
        body.innerHTML = `<img src="${_activePreviewUrl}" class="max-h-[65vh] rounded-xl object-contain" alt="preview" />`;
        modal.classList.remove('hidden');
        return;
      }
      if (mime === 'application/pdf') {
        _previewTextState = null;
        updatePreviewEditorUI();
        body.className = 'flex-1 overflow-auto my-4 flex items-center justify-center bg-slate-950/5 dark:bg-slate-950 rounded-2xl p-4 min-h-[280px]';
        body.innerHTML = `<iframe src="${_activePreviewUrl}" class="w-full h-[65vh] rounded-xl border-0"></iframe>`;
        modal.classList.remove('hidden');
        return;
      }

      const isLargeReadOnly = plainBytes.byteLength > VAULT_TEXT_MAX_BYTES;
      const sliceBytes = isLargeReadOnly ? plainBytes.subarray(0, VAULT_TEXT_PREVIEW_CAP) : plainBytes;
      const text = new TextDecoder().decode(sliceBytes);

      _previewTextState = {
        isText: true,
        isNew: false,
        editMode: Boolean(opts && opts.editMode && !isLargeReadOnly),
        item: (opts && opts.item) || null,
        metadata: Object.assign({}, metadata),
        originalText: text,
        currentText: text,
        dirty: false,
        readOnlyLarge: isLargeReadOnly,
        matches: [],
        activeMatchIdx: -1
      };

      populatePreviewMetaInputs(metadata, metadata.folderPath);
      const searchIn = document.getElementById('previewTextSearchInput');
      if (searchIn) searchIn.value = (opts && opts.initialQuery) ? String(opts.initialQuery) : '';
      renderPreviewTextWorkspace();
      modal.classList.remove('hidden');

      if (opts && opts.initialQuery) {
        runPreviewTextSearch(true);
      } else if (_previewTextState.editMode) {
        const ta = document.getElementById('previewTextArea');
        if (ta) setTimeout(() => ta.focus(), 40);
      }
    }

    function openNewTextFileModal() {
      if (!_memoryPassphrase) {
        openPassphraseModal(() => openNewTextFileModal());
        showToast('💡 請先解鎖主通行碼以建立加密純文字檔', 'info');
        return;
      }
      closePreviewModal(true);

      const modal = document.getElementById('previewModal');
      const title = document.getElementById('previewTitle');
      const subtitle = document.getElementById('previewSubtitle');
      const d = new Date();
      const pad2 = n => String(n).padStart(2, '0');
      const defaultName = `筆記-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.txt`;

      if (title) title.textContent = '📝 新增加密純文字檔';
      if (subtitle) subtitle.textContent = '內容將於瀏覽器端完成 PBKDF2 + AES-256-GCM 零知識加密後上傳';

      const initMeta = {
        originalName: defaultName,
        folderPath: _currentFolderPath,
        category: 'general',
        note: '',
        mimeType: 'text/plain;charset=utf-8',
        originalSize: 0
      };
      _previewTextState = {
        isText: true,
        isNew: true,
        editMode: true,
        item: null,
        metadata: initMeta,
        originalText: '',
        currentText: '',
        dirty: false,
        readOnlyLarge: false,
        matches: [],
        activeMatchIdx: -1
      };

      populatePreviewMetaInputs(initMeta, _currentFolderPath);
      const searchIn = document.getElementById('previewTextSearchInput');
      if (searchIn) searchIn.value = '';
      renderPreviewTextWorkspace();
      modal.classList.remove('hidden');
      const ta = document.getElementById('previewTextArea');
      if (ta) setTimeout(() => ta.focus(), 40);
    }

    async function saveVaultTextEditor(localOnly = false) {
      const st = _previewTextState;
      if (!st || !st.isText || st.readOnlyLarge) return;
      if (!_memoryPassphrase) {
        openPassphraseModal(() => saveVaultTextEditor(localOnly));
        return;
      }

      const ta = document.getElementById('previewTextArea');
      const text = ta ? ta.value : (st.currentText || '');
      st.currentText = text;

      const rawName = document.getElementById('previewFileNameInput')?.value || (st.metadata && st.metadata.originalName) || '';
      const fileName = sanitizeVaultTextFileName(rawName);
      const category = document.getElementById('previewCategorySelect')?.value || (st.metadata && st.metadata.category) || 'general';
      const note = (document.getElementById('previewNoteInput')?.value || '').trim();
      const folderPath = normalizeVaultFolderPath((st.metadata && st.metadata.folderPath) ?? _currentFolderPath);
      const mimeType = inferTextMimeType(fileName);

      const plainBytes = new TextEncoder().encode(text);
      if (plainBytes.byteLength > VAULT_TEXT_MAX_BYTES) {
        showToast('⚠️ 純文字檔編輯上限為 2 MB，請精簡內容後再儲存', 'error');
        return;
      }

      const flags = getEffectiveVaultTrackFlags();
      if (!localOnly && flags.unified && flags.noVaultScope) {
        showToast('⛔ 目前登入帳號沒有 Vault 雲端儲存權限，請改點「僅加密存本機」', 'error');
        return;
      }
      if (!localOnly && !flags.hasPi && !flags.hasGas) {
        showToast('請先登入全站帳號或設定雙軌連線，或改點「僅加密存本機」', 'error');
        openSettingsModal();
        return;
      }

      let oldItemsToDelete = [];
      if (st.item) {
        oldItemsToDelete.push(st.item);
      }
      if (!localOnly) {
        const sameNameMatches = _vaultItems.filter(it => {
          if (st.item && it.fileName === st.item.fileName) return false;
          if (!it.decryptedMeta) return false;
          return normalizeVaultFolderPath(it.decryptedMeta.folderPath) === folderPath &&
            it.decryptedMeta.originalName === fileName;
        });
        if (sameNameMatches.length > 0) {
          const okOverwrite = confirm(`加密資料夾「${folderPath || '根目錄'}」已有同名檔案「${fileName}」，要以新內容安全覆蓋舊檔嗎？`);
          if (!okOverwrite) return;
          oldItemsToDelete = oldItemsToDelete.concat(sameNameMatches);
        }
      }

      const saveBtn = document.getElementById('previewSaveCloudBtn');
      const saveLocalBtn = document.getElementById('previewSaveLocalBtn');
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '⏳ 加密儲存中...'; }
      if (saveLocalBtn) saveLocalBtn.disabled = true;

      try {
        const hashBuf = await window.crypto.subtle.digest('SHA-256', plainBytes);
        const sha256Hex = bufToHex(hashBuf);
        const virtualFile = {
          name: fileName,
          type: mimeType,
          size: plainBytes.byteLength,
          lastModified: Date.now(),
          arrayBuffer: async () => plainBytes.buffer.slice(plainBytes.byteOffset, plainBytes.byteOffset + plainBytes.byteLength)
        };

        const { containerBytes, header, metadata, vaultId } = await encryptFileToWbvlt(virtualFile, _memoryPassphrase, {
          account: flags.account,
          category,
          note,
          folderPath,
          precomputedPlainBytes: plainBytes,
          precomputedSha256: sha256Hex
        });

        if (localOnly) {
          triggerBrowserDownload(containerBytes, vaultId, 'application/octet-stream');
          st.isNew = false;
          st.metadata = metadata;
          st.originalText = text;
          st.dirty = false;
          updatePreviewEditorUI();
          showToast(`✅ 已加密並下載本機容器：${vaultId}`, 'success');
          return;
        }

        let piOk = false;
        let gasOk = false;
        if (flags.unified && window.WeberCloudStorage && typeof window.WeberCloudStorage.vaultUploadDual === 'function') {
          const upRes = await window.WeberCloudStorage.vaultUploadDual(vaultId, containerBytes);
          const oTrack = upRes && upRes.tracks ? upRes.tracks.oracle : null;
          const gTrack = upRes && upRes.tracks ? upRes.tracks.google_drive : null;
          piOk = Boolean(flags.hasPi && oTrack && oTrack.ok);
          gasOk = Boolean(flags.hasGas && gTrack && gTrack.ok);
        } else {
          const [piRes, gasRes] = await Promise.allSettled([
            flags.hasPi ? uploadWbvltToPi(vaultId, containerBytes) : Promise.reject(new Error('未啟用')),
            flags.hasGas ? uploadWbvltToGas(vaultId, containerBytes, header) : Promise.reject(new Error('未啟用'))
          ]);
          piOk = piRes.status === 'fulfilled';
          gasOk = gasRes.status === 'fulfilled';
        }

        if (!piOk && !gasOk) {
          throw new Error('雙軌雲端均上傳失敗，原有加密檔案已完整保留');
        }

        for (const oldItem of oldItemsToDelete) {
          await deleteItemFromClouds(oldItem).catch(() => {});
          _decryptedTextCache.delete(oldItem.fileName);
        }

        if (folderPath) {
          _customFolders.add(folderPath);
          await saveEncryptedCustomFolders(_memoryPassphrase);
        }
        _decryptedTextCache.set(vaultId, { text, size: plainBytes.byteLength, sha256: sha256Hex });

        await refreshVaultList();
        const savedItem = _vaultItems.find(x => x.fileName === vaultId) || null;
        st.isNew = false;
        st.item = savedItem;
        st.metadata = metadata;
        st.originalText = text;
        st.dirty = false;

        if (_activePreviewUrl) URL.revokeObjectURL(_activePreviewUrl);
        _activePreviewUrl = URL.createObjectURL(new Blob([plainBytes], { type: metadata.mimeType }));
        const dlBtn = document.getElementById('previewDownloadBtn');
        if (dlBtn) dlBtn.onclick = () => triggerBrowserDownload(plainBytes, metadata.originalName, metadata.mimeType);
        const titleEl = document.getElementById('previewTitle');
        const subEl = document.getElementById('previewSubtitle');
        if (titleEl) titleEl.textContent = `👁️ ${metadata.originalName} (${formatBytes(metadata.originalSize)})`;
        if (subEl) subEl.textContent = '已完成 AES-GCM + SHA-256 Copy-on-Write 加密存回雲端';
        populatePreviewMetaInputs(metadata, metadata.folderPath);
        updatePreviewEditorUI();

        const allOk = (!flags.hasPi || piOk) && (!flags.hasGas || gasOk);
        showToast(allOk ? `✅ 已加密儲存「${fileName}」至雙軌雲端` : `🟡 已加密儲存「${fileName}」（單軌成功，可稍後補同步）`, allOk ? 'success' : 'info');
      } catch (e) {
        showToast(`❌ 儲存失敗：${e.message}`, 'error');
      } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-up mr-1"></i> 加密儲存至雲端'; }
        if (saveLocalBtn) saveLocalBtn.disabled = false;
      }
    }

    function closePreviewModal(force = false) {
      if (!force && _previewTextState && _previewTextState.dirty) {
        if (!confirm('尚有未儲存的文字編輯內容，確定要放棄變更並關閉嗎？')) {
          return;
        }
      }
      clearVaultCustomHighlights();
      if (_activePreviewUrl) {
        URL.revokeObjectURL(_activePreviewUrl);
        _activePreviewUrl = null;
      }
      _previewTextState = null;
      updatePreviewEditorUI();
      const body = document.getElementById('previewBody');
      if (body) body.innerHTML = '';
      const modal = document.getElementById('previewModal');
      if (modal) modal.classList.add('hidden');
    }

    function updateContentSearchStatusUI(queryText = '', progressMsg = '') {
      const box = document.getElementById('vaultContentSearchStatus');
      if (!box) return;
      if (progressMsg) {
        box.classList.remove('hidden');
        box.innerHTML = `<span class="font-semibold">${escapeHtml(progressMsg)}</span>`;
        return;
      }
      if (!_contentSearchActive) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      const q = String(queryText || document.getElementById('vaultSearchInput')?.value || '').trim();
      let matchedFiles = 0;
      if (q) {
        for (const it of _vaultItems) {
          const c = _decryptedTextCache.get(it.fileName);
          if (c && findTextMatchRanges(c.text, q).length > 0) matchedFiles++;
        }
      }
      box.classList.remove('hidden');
      box.innerHTML = `
        <span>🔎 已於本機記憶體掃描 <strong>${_contentSearchScannedCount}</strong> 份加密文字檔，內文命中 <strong>${matchedFiles}</strong> 份檔案</span>
        <button type="button" onclick="clearVaultContentSearch()" class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-indigo-200 dark:border-indigo-700 text-[11px] font-bold hover:bg-indigo-100 dark:hover:bg-indigo-900 transition-all">清除內文搜尋</button>
      `;
    }

    function clearVaultContentSearch() {
      _contentSearchActive = false;
      const input = document.getElementById('vaultSearchInput');
      if (input) input.value = '';
      updateContentSearchStatusUI();
      renderVaultList();
    }

    async function searchVaultTextContents() {
      if (_isContentSearchRunning) return;
      const q = (document.getElementById('vaultSearchInput')?.value || '').trim();
      if (!q) {
        _contentSearchActive = false;
        updateContentSearchStatusUI();
        renderVaultList();
        const input = document.getElementById('vaultSearchInput');
        if (input) input.focus();
        showToast('請先於搜尋框輸入要搜尋的文字關鍵字', 'info');
        return;
      }
      if (!_memoryPassphrase) {
        openPassphraseModal(() => searchVaultTextContents());
        showToast('💡 搜尋加密檔案內文前，請先解鎖主通行碼', 'info');
        return;
      }

      _isContentSearchRunning = true;
      const btn = document.getElementById('vaultContentSearchBtn');
      if (btn) btn.disabled = true;

      try {
        if (_vaultItems.some(it => !it.decryptedMeta && !it.decryptFailed)) {
          await decryptAllLoadedHeaders(_memoryPassphrase);
        }
        const eligible = _vaultItems.filter(it => {
          if (!it.decryptedMeta || !isVaultTextFile(it.decryptedMeta)) return false;
          return Number(it.decryptedMeta.originalSize || 0) <= VAULT_TEXT_MAX_BYTES;
        });

        if (!eligible.length) {
          _contentSearchActive = true;
          _contentSearchScannedCount = 0;
          updateContentSearchStatusUI(q);
          renderVaultList();
          showToast('目前保險箱內沒有可搜尋的純文字加密檔', 'info');
          return;
        }

        const toDecrypt = eligible.filter(it => !_decryptedTextCache.has(it.fileName));
        let done = 0;
        const concurrency = 2;
        const queue = toDecrypt.slice();

        const worker = async () => {
          while (queue.length > 0 && _memoryPassphrase) {
            const it = queue.shift();
            if (!it) break;
            try {
              const containerBytes = await fetchContainerBytesSmart(it);
              const { metadata, plainBytes } = await decryptFullWbvltContainer(containerBytes, _memoryPassphrase);
              cacheDecryptedTextIfEligible(it.fileName, metadata, plainBytes);
            } catch (e) {}
            done++;
            updateContentSearchStatusUI(q, `⏳ 正在瀏覽器記憶體解密掃描文字檔 (${done}/${toDecrypt.length})...`);
          }
        };

        if (toDecrypt.length > 0) {
          updateContentSearchStatusUI(q, `⏳ 正在瀏覽器記憶體解密掃描文字檔 (0/${toDecrypt.length})...`);
          await Promise.all(Array.from({ length: Math.min(concurrency, toDecrypt.length) }, () => worker()));
        }

        _contentSearchActive = true;
        _contentSearchScannedCount = eligible.length;
        updateContentSearchStatusUI(q);
        renderVaultList();
      } finally {
        _isContentSearchRunning = false;
        if (btn) btn.disabled = false;
      }
    }

    function openVaultTextItemWithSearch(fileName, editMode = false) {
      const q = (document.getElementById('vaultSearchInput')?.value || '').trim();
      decryptAndDownloadItem(fileName, true, { editMode: Boolean(editMode), initialQuery: q });
    }

    function handleVaultSearchKeydown(e) {
      if (!e || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        searchVaultTextContents();
      }
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', (e) => {
        if (!_previewTextState || !_previewTextState.isText || !_previewTextState.editMode) return;
        const modal = document.getElementById('previewModal');
        if (!modal || modal.classList.contains('hidden')) return;
        if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 's') {
          e.preventDefault();
          saveVaultTextEditor(false);
        }
      });
    }
