(function () {
  const DEBUG = !!window.SCAN_MANAGER_DEBUG;
  const safeLog = {
    info: (...args) => { if (DEBUG && console && console.info) console.info(...args); },
    warn: (...args) => { if (DEBUG && console && console.warn) console.warn(...args); },
    error: (...args) => { if (DEBUG && console && console.error) console.error(...args); }
  };

  const scanManager = {
    // Initialize session state
    scanSession: {
      targetPart: null,
      matchedFields: new Set(),
      requiredFields: [],
    },

    startSessionForCurrentPart() {
      try {
        // Debug: snapshot the currentSelectedRow at session start
        try { console.info && console.info('scanManager.startSessionForCurrentPart: window.currentSelectedRow=', window.currentSelectedRow); } catch (e) {}
        this.scanSession.targetPart = window.currentSelectedRow || null;
        // Store a reference to the current selected row for later use (e.g. success barcodes)
        this.scanSession.currentSelectedRow = window.currentSelectedRow || null;
        try { console.info && console.info('scanManager.startSessionForCurrentPart: initial targetPart=', this.scanSession.targetPart); } catch (e) {}
        // If no explicit selection, try resolve from primary input value
        if (!this.scanSession.targetPart) {
          const primaryId = (typeof window.getPrimaryFieldId === 'function' && window.getPrimaryFieldId()) || (window.settings?.primaryFields?.[0]) || '';
          if (primaryId) {
            const primaryEl = document.getElementById(primaryId);
            const primaryVal = primaryEl ? (primaryEl.value || primaryEl.textContent || '') : '';
            if (primaryVal && typeof window.findPartDetails === 'function') {
              const resolved = window.findPartDetails(primaryVal);
              if (resolved) {
                this.scanSession.targetPart = resolved;
                try { console.info && console.info('scanManager.startSessionForCurrentPart: resolved targetPart from primary lookup=', resolved); } catch(e) {}
                // Populate input fields from resolved targetPart so UI and logs have values
                const fields = window.settings?.fields ?? [];
                fields.forEach(f => {
                  const fieldEl = document.getElementById(f.id);
                  try {
                    const val = (typeof window.getValueFromRow === 'function') ? window.getValueFromRow(resolved, f.id) : '';
                    if (fieldEl && val) fieldEl.value = val;
                  } catch (innerE) { /* ignore per best-effort population */ }
                });
              }
            }
          }
        }
        this.scanSession.matchedFields = new Set();
        this.scanSession.autoPrintStarted = false;
        this.scanSession.printingLabels = false;
        this.scanSession.printedBarcode1 = false;
        this.scanSession.printedBarcode2 = false;
        // clear any manual active selection
        this.scanSession._manualActive = null;
        // scan sequence tracking
        this.scanSession._seqCounter = 0;
        this.scanSession._scanSequence = [];
        // Read configured primary fields robustly (support array or comma-separated string).
        // Try multiple places: window.settings.primaryFields, window.settings.primaryField (legacy),
        // finally attempt to read local settings.json file as a last-resort fallback.
        let req = [];
        const pf = window.settings?.primaryFields;
        if (Array.isArray(pf) && pf.length > 0) {
          req = pf.slice();
        } else if (typeof pf === 'string' && pf.trim()) {
          req = pf.split(',').map(s => s.trim()).filter(Boolean);
        } else {
          const pfSing = window.settings?.primaryField ?? window.settings?.primary_field;
          if (typeof pfSing === 'string' && pfSing.trim()) req = [pfSing.trim()];
        }

        // Last resort: try loading settings.json from disk (synchronous XHR) to recover configuration
        if ((!req || req.length === 0) && typeof XMLHttpRequest !== 'undefined') {
          try {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', 'settings.json', false);
            xhr.send(null);
            if (xhr.status === 200) {
              try {
                const parsed = JSON.parse(xhr.responseText || '{}');
                if (Array.isArray(parsed.primaryFields) && parsed.primaryFields.length > 0) req = parsed.primaryFields.slice();
                else if (typeof parsed.primaryField === 'string' && parsed.primaryField.trim()) req = [parsed.primaryField.trim()];
              } catch (e) {
                safeLog.warn('scanManager: settings.json parse failed', e);
              }
            }
          } catch (e) {
            // Ignore network/file errors; this is best-effort
          }
        }

        // Ensure settings.fields exists; if missing, try to load settings.json (best-effort) so we can resolve labels
        let settingFields = window.settings?.fields ?? [];
        if ((!Array.isArray(settingFields) || settingFields.length === 0) && typeof XMLHttpRequest !== 'undefined') {
          try {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', 'settings.json', false);
            xhr.send(null);
            if (xhr.status === 200) {
              try {
                const parsed = JSON.parse(xhr.responseText || '{}');
                if (Array.isArray(parsed.fields) && parsed.fields.length > 0) {
                  window.settings = window.settings || {};
                  window.settings.fields = parsed.fields.slice();
                  settingFields = window.settings.fields;
                }
              } catch (e) { safeLog.warn('scanManager: parse settings.json failed', e); }
            }
          } catch (e) { /* ignore */ }
        }

        const originalReq = req.slice();
        if (Array.isArray(settingFields) && settingFields.length > 0) {
          const knownIds = settingFields.map(f => f.id).filter(Boolean);
          req = req.filter(id => knownIds.includes(id));
        } else {
          req = originalReq.slice();
        }

        // Detect missing DOM elements for required fields. If any are missing, try to rebuild inputs once before failing
        try {
          let missing = (req || []).filter(id => !document.getElementById(id));
          if (missing.length > 0) {
            safeLog.warn && safeLog.warn('scanManager: required primary field DOM elements missing, attempting rebuild', missing);
            // Try user-provided rebuild routine if available (best-effort)
            try {
              if (typeof window.rebuildInputUI === 'function') {
                window.rebuildInputUI();
                // re-evaluate missing after rebuild
                missing = (req || []).filter(id => !document.getElementById(id));
              }
            } catch (re) {
              safeLog.warn && safeLog.warn('scanManager: rebuildInputUI threw', re);
            }
          }

          if (missing.length > 0) {
            console.error && console.error('scanManager: required primary field DOM elements not found after rebuild attempt:', missing);
            this.scanSession._hasMissingFields = true;
            this.scanSession._missingFields = missing.slice();
          } else {
            this.scanSession._hasMissingFields = false;
            this.scanSession._missingFields = [];
          }
        } catch(e) {
          this.scanSession._hasMissingFields = false;
          this.scanSession._missingFields = [];
        }

        // Log selected required fields and settings snapshot for diagnostics, including label mapping
        try {
          // primaryFields and settings.fields info suppressed to avoid intermediate logging
          const sf = window.settings && window.settings.fields;
        } catch (e) {}
        this.scanSession.requiredFields = req;
        safeLog.info && safeLog.info('scanManager: requiredFields initialized (raw)', req);

        // Filter requiredFields to only include fields that have actual values in the selected part
        // Treat "NA", "N/A", "", null, undefined as empty
        try {
          const target = this.scanSession.targetPart;
          if (target && typeof window.getValueFromRow === 'function') {
            const hasValue = (fid) => {
              const val = window.getValueFromRow(target, fid) || '';
              return val && val.trim() && val.toUpperCase() !== 'NA' && val.toUpperCase() !== 'N/A';
            };
            const filtered = (req || []).filter(hasValue);
            if (filtered.length !== req.length) {
              safeLog.info && safeLog.info('scanManager: filtered requiredFields by value', { original: req, filtered });
            }
            this.scanSession.requiredFields = filtered;
            req = filtered;
          }
        } catch (e) {
          safeLog.warn && safeLog.warn('scanManager: value filtering failed', e);
        }

        // Hide DOM inputs for fields that are not in requiredFields (empty/NA)
        try {
          const settingFields = window.settings?.fields || [];
          settingFields.forEach(f => {
            const el = document.getElementById(f.id);
            if (el) {
              const row = el.closest('.row');
              if (req.includes(f.id)) {
                el.style.display = '';
                if (row) row.style.display = '';
              } else {
                el.style.display = 'none';
                if (row) row.style.display = 'none';
              }
            }
          });
        } catch (e) {}
        this._ensurePanelExists();
        // ensure panel is visible for immediate user feedback
        try {
          const p = document.getElementById('multi-scan-panel'); if (p) p.style.display = 'block';
        } catch (e) {}
        this._renderPanel(req);
        this._highlightPendingFields();

        // Broadcast session update to mobile clients (if available)
        try {
          const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
          try {
            const fieldsInfo = (settingFields || []).filter(f=>req.includes(f.id)).map(f=>({ id: f.id, label: f.label }));
            const active = this.scanSession._manualActive || (req && req.length>0 ? req[0] : null);
            ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
              selectedRowIndex: window.currentSelectedRowIndex || null,
              requiredFields: req,
              fields: fieldsInfo,
              activeField: active
            });
          } catch (e) {}
        } catch (e) {}

        // Attach click handlers to inputs so operator can manually pick active field
        try {
          (req || []).forEach((fid) => {
            const inp = document.getElementById(fid);
            if (!inp) return;
            inp.style.cursor = 'pointer';
            inp.addEventListener('click', (ev) => {
              try { this._setManualActiveField(fid); } catch (e) { console.error('manual active set error', e); }
            });
          });
        } catch (e) {}
      } catch (e) {
        console.error("scanManager.startSessionForCurrentPart error:", e);
      }
    },

    _highlightPendingFields: function () {
      const fields = this.scanSession.requiredFields || [];
      fields.forEach((fid, idx) => {
        const input = document.getElementById(fid);
        if (!input) return;
        input.classList.remove("scan-active", "scan-passed", "scan-failed");
        input.classList.add("scan-pending");
      });
      // If operator manually selected a field, honour that
      const manual = this.scanSession._manualActive;
      if (manual && fields.includes(manual) && !this.scanSession.matchedFields.has(manual)) {
        const mEl = document.getElementById(manual);
        if (mEl) {
          mEl.classList.remove('scan-pending');
          mEl.classList.add('scan-active');
          try { if (window.safeFocus) window.safeFocus(mEl); else mEl.focus && mEl.focus(); } catch (e) {}
        }
        this._updatePanelStatus();
        return;
      }

      // mark first as active
      const first = fields[0];
      if (first) {
        const firstInput = document.getElementById(first);
        if (firstInput) {
          firstInput.classList.remove("scan-pending");
          firstInput.classList.add("scan-active");
          try {
            try { if (window.safeFocus) window.safeFocus(firstInput); else firstInput.focus && firstInput.focus(); } catch (e) {}
          } catch (e) {}
        }
      }
      // notify mobile clients about active field change
      try {
        const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
        try {
          const fieldsInfo = (window.settings && window.settings.fields || []).filter(f=>fields.includes(f.id)).map(f=>({ id: f.id, label: f.label }));
          const activeField = (this.scanSession._manualActive && fields.includes(this.scanSession._manualActive)) ? this.scanSession._manualActive : first;
          ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
            selectedRowIndex: window.currentSelectedRowIndex || null,
            requiredFields: fields,
            fields: fieldsInfo,
            activeField: activeField
          });
        } catch (e) {}
      } catch (e) {}
      // update panel visuals
      this._updatePanelStatus();
    },

    _advanceToNextField: function () {
      const fields = this.scanSession.requiredFields || [];
      for (const fid of fields) {
        // if manual active is set, skip advancing past it until it's matched
        if (this.scanSession._manualActive && this.scanSession._manualActive !== fid && !this.scanSession.matchedFields.has(this.scanSession._manualActive)) {
          // keep the manual active in place
          return this.scanSession._manualActive;
        }
        if (!this.scanSession.matchedFields.has(fid)) {
          // set this as active
          fields.forEach((f) => {
            const inp = document.getElementById(f);
            if (!inp) return;
            inp.classList.remove("scan-active");
            if (!this.scanSession.matchedFields.has(f)) inp.classList.add("scan-pending");
          });
          const next = document.getElementById(fid);
          if (next) {
            next.classList.remove("scan-pending");
            next.classList.add("scan-active");
            try { if (window.safeFocus) window.safeFocus(next); else next.focus && next.focus(); } catch (e) {}
          try { const lab = (window.settings && window.settings.fields || []).find(f=>f.id===fid)?.label || fid; /* advanced to active field (silent) */ } catch(e){}
          }
          this._updatePanelStatus();
          // broadcast the new active field
          try {
            const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
            try {
              const fieldsInfo = (window.settings && window.settings.fields || []).filter(f=>fields.includes(f)).map(f=>({ id: f.id, label: f.label }));
              ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
                selectedRowIndex: window.currentSelectedRowIndex || null,
                requiredFields: fields,
                fields: fieldsInfo,
                activeField: fid
              });
            } catch(e){}
          } catch(e){}
          return fid;
        }
      }
      this._updatePanelStatus();
      return null;
    },

    _compare: function (cleanedCode, expectedValue) {
      const op = (window.settings && window.settings.scanOperation) || "equals";
      const normalize = (s) => {
        try {
          return String(s || "").normalize("NFKC").trim().toLowerCase();
        } catch (e) {
          return String(s || "").trim().toLowerCase();
        }
      };

      try {
        if (op === "regex") {
          try {
            const re = new RegExp(expectedValue, "i");
            return re.test(String(cleanedCode || ""));
          } catch (e) {
            // invalid regex -> fallback to normalized equals
            return normalize(cleanedCode) === normalize(expectedValue);
          }
        }

        const a = normalize(cleanedCode);
        const b = normalize(expectedValue);

        if (op === "equals") return a === b;
        if (op === "contains") return a.includes(b) || b.includes(a);
        if (op === "startsWith") return a.startsWith(b) || b.startsWith(a);
      } catch (e) {
        safeLog.error("scanManager compare error, falling back to equals", e);
        try { return String(cleanedCode || "") === String(expectedValue || ""); } catch (_) { return false; }
      }
      return false;
    },

    /********** Panel UI helpers **********/
    _ensurePanelExists: function () {
      try {
        if (document.getElementById('multi-scan-panel')) return;
        const container = document.createElement('div');
        container.id = 'multi-scan-panel';
        // Respect global setting to show/hide the panel by default
        try {
          const hide = (window.settings && window.settings.showMultiScanPanel === false);
          container.style.display = hide ? 'none' : 'block';
        } catch (e) { container.style.display = 'block'; }
        container.style.padding = '10px';
        container.style.marginTop = '12px';
        container.style.background = 'linear-gradient(90deg,#002b55, #003b77)';
        container.style.borderRadius = '8px';
        container.style.color = 'white';
        container.style.fontSize = '14px';
        container.style.boxShadow = '0 4px 12px rgba(0,0,0,0.35)';
        container.innerHTML = `
          <div id="multi-scan-title" style="font-weight:700; color: #ffd54f; margin-bottom:8px">Multi-field Scan Status</div>
          <div id="multi-scan-list" style="display:flex;flex-direction:column;gap:6px"></div>
          <div style="display:flex;align-items:center;justify-content:space-between;margin-top:10px">
            <div id="multi-scan-progress" style="flex:1;height:8px;background:#07315a;border-radius:6px;margin-right:8px;overflow:hidden">
              <div id="multi-scan-progress-fill" style="height:100%;width:0%;background:linear-gradient(90deg,#00c853,#b2ff59);"></div>
            </div>
            <div id="multi-scan-overall" style="min-width:110px;text-align:center;padding:6px 10px;border-radius:6px;background:#1f4e79;font-weight:700">READY</div>
          </div>`;

        // Try to insert into right-section or fallback to body
        const right = document.getElementById('status-section') || document.getElementById('main-content') || document.body;
          // insert panel at top of right section so it appears above datetime/info boxes
          if (right.firstChild) {
            right.prepend(container);
          } else {
            right.appendChild(container);
          }
      } catch (e) {
        console.error('scanManager._ensurePanelExists error', e);
      }
    },

    _renderPanel: function (fields) {
      try {
        this._ensurePanelExists();
        const list = document.getElementById('multi-scan-list');
        if (!list) return;
        list.innerHTML = '';
        (fields || []).forEach((fid) => {
          const label = (window.settings && (window.settings.fields || []).find(f=>f.id===fid)?.label) || fid;
          const item = document.createElement('div');
          item.className = 'multi-scan-item';
          item.dataset.fieldId = fid;
          item.style.display = 'flex';
          item.style.alignItems = 'center';
          item.style.justifyContent = 'space-between';
          item.style.padding = '6px 8px';
          item.style.borderRadius = '6px';
          item.style.background = 'rgba(255,255,255,0.03)';
          item.innerHTML = `<div style="display:flex;gap:10px;align-items:center"><div class="multi-scan-icon" style="width:14px;height:14px;border-radius:50%;background:#ffd54f"></div><div style="font-weight:600">${label}</div></div><div class="multi-scan-state" style="font-weight:700;color:#ffd54f">PENDING</div>`;
          // clicking a panel item manually activates that field for scanning
          try { item.addEventListener('click', () => { this._setManualActiveField(fid); }); } catch(e){}
          list.appendChild(item);
        });
        this._updatePanelStatus();
      } catch (e) {
        console.error('scanManager._renderPanel error', e);
      }
    },

    _setManualActiveField: function (fid) {
      try {
        if (!fid) return;
        // clear any previously active classes
        const fields = this.scanSession.requiredFields || [];
        fields.forEach((f) => {
          const inp = document.getElementById(f);
          if (!inp) return;
          inp.classList.remove('scan-active');
          if (!this.scanSession.matchedFields.has(f)) inp.classList.add('scan-pending');
        });

        // set manual active
        this.scanSession._manualActive = fid;
        const el = document.getElementById(fid);
        if (el) {
          el.classList.remove('scan-pending', 'scan-failed');
          el.classList.add('scan-active');
          try { if (window.safeFocus) window.safeFocus(el); else el.focus && el.focus(); } catch (e) {}
        }
        try { const lab = (window.settings && window.settings.fields || []).find(f=>f.id===fid)?.label || fid; /* manual active field set (silent) */ } catch(e){}
        // ensure panel reflects manual active
        try { this._updatePanelStatus(); } catch (e) {}
        // Broadcast manual active change to mobile clients
        try {
          const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
          try {
            ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
              selectedRowIndex: window.currentSelectedRowIndex || null,
              requiredFields: this.scanSession.requiredFields || [],
              matchedFields: Array.from(this.scanSession.matchedFields || []),
              activeField: this.scanSession._manualActive || null
            });
          } catch (e) {}
        } catch (e) {}
      } catch (e) {
        console.error('scanManager._setManualActiveField error', e);
      }
    },

    _updatePanelStatus: function () {
      try {
        const fields = this.scanSession.requiredFields || [];
        const total = fields.length || 1;
        let passed = 0;
        const allPassed = fields.length > 0 && fields.every((f) => this.scanSession.matchedFields.has(f));
        fields.forEach((fid) => {
          const item = document.querySelector(`#multi-scan-list .multi-scan-item[data-field-id="${fid}"]`);
          const stateEl = item?.querySelector('.multi-scan-state');
          const icon = item?.querySelector('.multi-scan-icon');
          if (!item || !stateEl) return;
          // clear any transient manual visuals
          item.style.border = '';
          item.style.boxShadow = '';
          if (this.scanSession.matchedFields.has(fid)) {
            passed++;
            if (allPassed) {
              // Final overall pass - green
              stateEl.textContent = 'PASSED';
              stateEl.style.color = '#b2ff59';
              item.style.background = 'rgba(0,200,83,0.12)';
              if (icon) icon.style.background = '#b2ff59';
            } else {
              // Intermediate per-field pass: show yellow so operator sees progress
              stateEl.textContent = 'PASSED';
              stateEl.style.color = '#b2ff59';
              item.style.background = 'rgba(255,213,79,0.16)';
              if (icon) icon.style.background = '#b2ff59';
            }
          } else {
            const inp = document.getElementById(fid);
            if (inp && inp.classList.contains('scan-active')) {
              // Use yellow visual for active scanning (operator-friendly)
              stateEl.textContent = 'SCANNING';
              stateEl.style.color = '#ffd54f';
              item.style.background = 'rgba(255,213,79,0.16)';
              if (icon) icon.style.background = '#ffd54f';
            } else if (inp && inp.classList.contains('scan-failed')) {
              stateEl.textContent = 'FAILED';
              stateEl.style.color = '#fff';
              item.style.background = 'rgba(255,59,48,0.15)';
              if (icon) icon.style.background = '#ff3b30';
              // If this failed field is the manualActive, add a resume highlight
              if (this.scanSession._manualActive === fid) {
                item.style.border = '2px solid rgba(255,193,7,0.9)';
                item.style.boxShadow = '0 0 10px rgba(255,193,7,0.12)';
              }
            } else {
              stateEl.textContent = 'PENDING';
              stateEl.style.color = '#ffd54f';
              item.style.background = 'rgba(255,255,255,0.03)';
              if (icon) icon.style.background = '#ffd54f';
            }
          }
        });

        const pct = Math.round((passed / total) * 100);
        const fill = document.getElementById('multi-scan-progress-fill');
        if (fill) fill.style.width = pct + '%';

        const overall = document.getElementById('multi-scan-overall');
        if (overall) {
          if (passed === total) {
            overall.textContent = 'All Passed';
            overall.style.background = 'linear-gradient(90deg,#00c853,#66bb6a)';
            overall.style.color = '#022';
          } else if (passed === 0) {
            overall.textContent = 'WAITING';
            overall.style.background = '#1f4e79';
            overall.style.color = '#ffd54f';
          } else {
            overall.textContent = `${passed}/${total}`;
            overall.style.background = 'linear-gradient(90deg,#ffd54f,#ffb300)';
            overall.style.color = '#022';
          }
        }
      } catch (e) {
        console.error('scanManager._updatePanelStatus error', e);
      }
    },

    _updateVerificationUI: function (statusText, scannedValue, statusClass) {
      try {
        // clear any pending clear timer for verification UI
        try { clearTimeout(this._verificationClearTimer); } catch (e) {}
        const sdv = document.getElementById("scan-data-value");
        if (sdv) sdv.textContent = scannedValue || "";
        const sst = document.getElementById("scan-status-value");
        if (sst) {
          sst.textContent = statusText || "";
          sst.classList.remove("ok", "failed", "scanning");
          if (statusClass) sst.classList.add(statusClass);
        }
      } catch (e) { /* best-effort UI update */ }
    },

    _clearVerificationUI: function (delayMs) {
      try {
        clearTimeout(this._verificationClearTimer);
        this._verificationClearTimer = setTimeout(() => {
          try {
            const sdv = document.getElementById("scan-data-value"); if (sdv) sdv.textContent = "";
            const sst = document.getElementById("scan-status-value"); if (sst) { sst.textContent = ""; sst.classList.remove("ok","failed","scanning"); }
            const part = document.getElementById("part-code-status-value"); if (part) { part.textContent = ""; part.classList.remove("ok","failed"); }
          } catch (e) {}
        }, delayMs || 1200);
      } catch (e) { /* ignore */ }
    },

    _showReadyState: function () {
      try {
        const passEl = document.getElementById('pass-status');
        if (passEl) {
          passEl.textContent = 'READY';
          passEl.classList.remove('failed','pass-box');
          passEl.style.background = '';
          passEl.style.color = '';
          passEl.style.border = '';
          passEl.style.boxShadow = '';
        }
        // Clear verification related UI
        try {
          const sdv = document.getElementById('scan-data-value'); if (sdv) { sdv.textContent = ''; sdv.classList.remove('scanned-success'); }
          const sst = document.getElementById('scan-status-value'); if (sst) { sst.textContent = ''; sst.classList.remove('ok','failed','scanning'); sst.style.background = ''; sst.style.color = ''; }
          const part = document.getElementById('part-code-status-value'); if (part) { part.textContent = ''; part.classList.remove('ok','failed'); part.style.background = ''; part.style.color = ''; }
          const overall = document.getElementById('multi-scan-overall'); if (overall) { overall.textContent = 'READY'; overall.style.background = ''; overall.style.color = '#ffd54f'; }
        } catch (e) {}
      } catch (e) { /* ignore */ }
    },

    _clearPanelAfterDelay(delayMs, clearMatched, hidePanel = true) {
      try {
        clearTimeout(this._panelClearTimer);
        this._panelClearTimer = setTimeout(() => {
          try {
            if (clearMatched) {
              // Reset matched fields and manual active, then re-highlight first pending field
              this.scanSession.matchedFields = new Set();
              this.scanSession._manualActive = null;
              try { this._highlightPendingFields(); } catch (e) {}
              try { this._updatePanelStatus(); } catch (e) {}
            }
          } catch (innerE) { /* ignore */ }
          const panel = document.getElementById('multi-scan-panel');
          if (panel && hidePanel) panel.style.display = 'none';
        }, delayMs || 1200);
      } catch (e) {
        console.error('scanManager._clearPanelAfterDelay error', e);
      }
    },

    // Modal UI disabled — simple full-screen overlay with loader during label printing.
    _ensurePrintOverlayExists: function () {
      if (document.getElementById('print-labels-overlay')) return;
      const overlay = document.createElement('div');
      overlay.id = 'print-labels-overlay';
      overlay.style.position = 'fixed';
      overlay.style.left = '0';
      overlay.style.top = '0';
      overlay.style.width = '100%';
      overlay.style.height = '100%';
      overlay.style.zIndex = '999999';
      overlay.style.display = 'none';
      overlay.style.alignItems = 'center';
      overlay.style.justifyContent = 'center';
      overlay.style.background = 'rgba(0,0,0,0.75)';
      overlay.style.color = '#fff';
      overlay.style.flexDirection = 'column';
      overlay.style.gap = '12px';

      const spinner = document.createElement('div');
      spinner.style.width = '48px';
      spinner.style.height = '48px';
      spinner.style.border = '5px solid rgba(255,255,255,0.35)';
      spinner.style.borderTopColor = '#fff';
      spinner.style.borderRadius = '50%';
      spinner.style.animation = 'print-labels-spin 0.8s linear infinite';
      overlay.appendChild(spinner);

      const text = document.createElement('div');
      text.id = 'print-labels-overlay-text';
      text.style.fontSize = '18px';
      text.style.fontWeight = '700';
      text.textContent = 'Printing labels...';
      overlay.appendChild(text);

      const spinnerStyle = document.createElement('style');
      spinnerStyle.textContent = '@keyframes print-labels-spin { to { transform: rotate(360deg); } }';
      document.head.appendChild(spinnerStyle);

      document.body.appendChild(overlay);
    },

    // Print both labels silently and return to main screen (no modal / proceed UI).
    _printLabelsAndComplete: async function () {
      try {
        const session = this.scanSession;
        if (!session) return;
        if (!session.autoPrintStarted) {
          session.autoPrintStarted = true;
          this._ensurePrintOverlayExists();
          const overlay = document.getElementById('print-labels-overlay');
          const overlayText = document.getElementById('print-labels-overlay-text');
          overlay.style.display = 'flex';
          overlayText.textContent = 'Printing labels...';
          await this._onFinalPassPrint(null);
          overlay.style.display = 'none';
        }
        // Return to main screen / ready state for next scan
        try { this._onFinalPassProceed(); } catch (e) { console.error('scanManager: proceed/reset error', e); }
      } catch (e) {
        try { document.getElementById('print-labels-overlay')?.style?.setProperty('display','none'); } catch (_e) {}
        console.error('scanManager._printLabelsAndComplete error', e);
      }
    },

    _generateAndDisplayBarcode: async function () {
      try {
        // Check if BarcodeGenerator is available
        if (typeof window.BarcodeGenerator === 'undefined') {
          console.warn('scanManager: BarcodeGenerator not available');
          return;
        }

        // Reuse previously-generated barcodes if present to avoid regeneration mismatch
        let barcodeRecord1 = null;
        let barcodeRecord2 = null;
        let alreadyGenerated = false;
        try {
          if (this.scanSession && this.scanSession.generatedBarcode1) {
            barcodeRecord1 = this.scanSession.generatedBarcode1;
            barcodeRecord2 = this.scanSession.generatedBarcode2 || barcodeRecord1;
            alreadyGenerated = true;
          }
        } catch (e) { /* ignore */ }

        // Generate if not already present
        if (!alreadyGenerated) {
          barcodeRecord1 = window.BarcodeGenerator.generateBarcodeRecord(new Date());
          // Attempt to generate a second unique barcode; bump time slightly until different
          let attempt = 0;
          while (attempt < 8) {
            const t = Date.now() + 15 * (attempt + 1);
            barcodeRecord2 = window.BarcodeGenerator.generateBarcodeRecord(new Date(t));
            if (barcodeRecord2 && barcodeRecord1 && barcodeRecord2.barcode !== barcodeRecord1.barcode) break;
            attempt++;
          }

          if (!barcodeRecord1) {
            console.error('scanManager: failed to generate first barcode');
            return;
          }
          if (!barcodeRecord2) {
            // fallback: if generator couldn't produce a second unique code, derive one by incrementing last digit
            try {
              const b = String(barcodeRecord1.barcode || '');
              const data = b.slice(0, 12);
              let incremented = BigInt(data) + 1n;
              const nextData = incremented.toString().padStart(12, '0').slice(-12);
              let sum = 0;
              let multiplyByThree = true;
              for (let i = 11; i >= 0; i--) {
                let digit = Number(nextData[i]);
                if (multiplyByThree) digit *= 3;
                sum += digit;
                multiplyByThree = !multiplyByThree;
              }
              const alt = nextData + String((10 - (sum % 10)) % 10);
              barcodeRecord2 = Object.assign({}, barcodeRecord1, { barcode: alt, barcodeFormatted: window.BarcodeGenerator.formatBarcode(alt) });
            } catch (e) {
              barcodeRecord2 = barcodeRecord1;
            }
          }

          // Resolve CustomerKitPartcode and PartCode from the currently selected master row.
          // Prefer window.masterData[currentSelectedRowIndex] (object with named keys).
          // Fall back to raw array row resolved via window.headerInfos column names.
          try {
            const rowIdx = window.currentSelectedRowIndex != null
              ? Number(window.currentSelectedRowIndex)
              : null;
            let custVal = "";
            let partVal = "";
            if (rowIdx != null && Array.isArray(window.masterData) && rowIdx >= 0 && rowIdx < window.masterData.length) {
              const rowObj = window.masterData[rowIdx];
              custVal = String(rowObj && rowObj["CustomerKitPartcode"] || "").trim();
              partVal = String(rowObj && rowObj["PartCode"] || "").trim();
            } else {
              const row = this.scanSession.currentSelectedRow;
              if (Array.isArray(row) && Array.isArray(window.headerInfos)) {
                const idxFor = (name) => {
                  const hi = window.headerInfos.find(
                    (h) => h && String(h.name || "") === String(name),
                  );
                  return hi ? window.headerInfos.indexOf(hi) : -1;
                };
                const custIdx = idxFor("CustomerKitPartcode");
                const partIdx = idxFor("PartCode");
                custVal =
                  custIdx >= 0 && row[custIdx] !== undefined && row[custIdx] !== null
                    ? String(row[custIdx] || "").trim()
                    : "";
                partVal =
                  partIdx >= 0 && row[partIdx] !== undefined && row[partIdx] !== null
                    ? String(row[partIdx] || "").trim()
                    : "";
              }
            }
            // Only override when real values exist (not NA / N/A / empty)
            if (custVal && custVal.toUpperCase() !== "NA" && custVal.toUpperCase() !== "N/A") {
              barcodeRecord1 = {
                ...barcodeRecord1,
                barcode: custVal,
                barcodeFormatted: window.BarcodeGenerator.formatBarcode(custVal),
                labelType: "customerKitPartcode",
              };
            }
            if (partVal && partVal.toUpperCase() !== "NA" && partVal.toUpperCase() !== "N/A") {
              barcodeRecord2 = {
                ...barcodeRecord2,
                barcode: partVal,
                barcodeFormatted: window.BarcodeGenerator.formatBarcode(partVal),
                labelType: "partCode",
              };
            }
          } catch (e) {
            // non-fatal – keep the originally generated barcodes
          }

          // Store (possibly overridden) barcodes in session for printing/export
          try { this.scanSession.generatedBarcode1 = barcodeRecord1; } catch (e) {}
          try { this.scanSession.generatedBarcode2 = barcodeRecord2; } catch (e) {}
        }

        // Get barcode container
        const container = document.getElementById('final-pass-barcode-container');
        if (!container) return;
        const getLabelDateText = (rec) => {
          if (!rec || rec.labelType !== "customerKitPartcode") return "";
          const date = rec.scanDateTime ? new Date(rec.scanDateTime) : new Date();
          if (Number.isNaN(date.getTime())) {
            throw new Error("CustomerKitPartcode label has an invalid scan date.");
          }
          return date.toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "2-digit",
            year: "2-digit",
          });
        };
        // Display two barcodes + human-readable text
        if (typeof JsBarcode !== 'undefined') {
          container.innerHTML = '';
          const wrapper = document.createElement('div');
          wrapper.style.display = 'flex';
          wrapper.style.flexDirection = 'row';
          wrapper.style.gap = '12px';
          wrapper.style.alignItems = 'center';
          wrapper.style.justifyContent = 'center';
          wrapper.style.width = '100%';
          wrapper.style.height = '100%';

          const makeBlock = (rec) => {
            const block = document.createElement('div');
            block.style.display = 'flex';
            block.style.flexDirection = 'column';
            block.style.alignItems = 'center';
            block.style.justifyContent = 'center';
            block.style.flex = '1 1 50%';
            block.style.height = '100%';
            block.style.boxSizing = 'border-box';
            block.style.background = '#fff';
            block.style.borderRadius = '6px';
            block.style.padding = '6px';

            const labelDateText = getLabelDateText(rec);
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.style.width = '100%';
            svg.style.height = labelDateText ? '52%' : '70%';
            svg.style.display = 'block';
            block.appendChild(svg);

            const textEl = document.createElement('div');
            textEl.style.marginTop = '6px';
            textEl.style.fontFamily = 'monospace';
            textEl.style.fontSize = '16px';
            textEl.style.fontWeight = '700';
            textEl.style.color = '#022';
            textEl.textContent = rec.barcodeFormatted || rec.barcode;
            block.appendChild(textEl);

            if (labelDateText) {
              const dateEl = document.createElement('div');
              dateEl.style.marginTop = '2px';
              dateEl.style.fontFamily = 'Arial, sans-serif';
              dateEl.style.fontSize = '13px';
              dateEl.style.fontWeight = '700';
              dateEl.style.color = '#022';
              dateEl.textContent = labelDateText;
              block.appendChild(dateEl);
            }

            // render barcode
            try {
              JsBarcode(svg, rec.barcode, {
                format: 'CODE128',
                width: 2,
                height: 60,
                displayValue: true,
                fontOptions: 'bold',
                fontSize: 14,
                margin: 0,
                lineColor: '#000000',
                background: '#ffffff'
              });
              svg.setAttribute('width', '100%');
              svg.setAttribute('height', '100%');
              svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
            } catch (e) {
              // ignore rendering errors
            }

            return block;
          };

          wrapper.appendChild(makeBlock(barcodeRecord1));
          wrapper.appendChild(makeBlock(barcodeRecord2));
          container.appendChild(wrapper);
          return;
        }

        // Fallback: show barcode as text only (no metadata)
        const fallbackWrapper = document.createElement('div');
        fallbackWrapper.style.display = 'flex';
        fallbackWrapper.style.flexDirection = 'row';
        fallbackWrapper.style.alignItems = 'center';
        fallbackWrapper.style.justifyContent = 'center';
        fallbackWrapper.style.width = '100%';
        fallbackWrapper.style.height = '100%';

        const makeFallbackBlock = (rec) => {
          const block = document.createElement('div');
          block.style.display = 'flex';
          block.style.flexDirection = 'column';
          block.style.alignItems = 'center';
          block.style.justifyContent = 'center';
          block.style.flex = '1 1 50%';

          const value = document.createElement('div');
          value.style.fontFamily = 'monospace';
          value.style.fontSize = '24px';
          value.style.fontWeight = 'bold';
          value.style.color = '#000';
          value.style.textAlign = 'center';
          value.textContent = rec.barcodeFormatted || rec.barcode;
          block.appendChild(value);

          const labelDateText = getLabelDateText(rec);
          if (labelDateText) {
            const date = document.createElement('div');
            date.style.marginTop = '4px';
            date.style.fontFamily = 'Arial, sans-serif';
            date.style.fontSize = '13px';
            date.style.fontWeight = '700';
            date.textContent = labelDateText;
            block.appendChild(date);
          }
          return block;
        };

        fallbackWrapper.appendChild(makeFallbackBlock(barcodeRecord1));
        fallbackWrapper.appendChild(makeFallbackBlock(barcodeRecord2));
        container.replaceChildren(fallbackWrapper);

      } catch (e) {
        console.error('scanManager._generateAndDisplayBarcode error', e);
      }
    },

    // Hide any in-progress print overlay (no modal left to close).
    _hideFinalPassModal: function () {
      try {
        const overlay = document.getElementById('print-labels-overlay');
        if (overlay) overlay.style.display = 'none';
      } catch (e) { console.error('scanManager._hideFinalPassModal error', e); }
    },

    _onFinalPassPrint: async function (button) {
      const session = this.scanSession;
      if (session && session.printingLabels) return false;
      if (session) session.printingLabels = true;

      const printOverlay = document.getElementById('final-pass-print-overlay');
      const overlayText = document.getElementById('final-pass-print-overlay-text');
      const printStatus = document.getElementById('final-pass-print-status');
      const proceedButton = document.getElementById('final-pass-proceed-btn');

      if (printOverlay) printOverlay.style.display = 'flex';
      if (proceedButton) proceedButton.disabled = true;

      try {
        const barcodeRecord1 = this.scanSession.generatedBarcode1 || this.scanSession.generatedBarcode;
        const barcodeRecord2 = this.scanSession.generatedBarcode2 || barcodeRecord1;
        if (!barcodeRecord1) {
          throw new Error('No barcode labels are available to print.');
        }
        if (typeof window.BarcodeDisplay === 'undefined' || typeof window.BarcodeDisplay.printBarcode !== 'function') {
          throw new Error('The barcode printer is unavailable.');
        }

        if (button) {
          button.disabled = true;
        }
        const labels = [
          { record: barcodeRecord1, printedKey: 'printedBarcode1' },
          { record: barcodeRecord2, printedKey: 'printedBarcode2' },
        ];
        for (let index = 0; index < labels.length; index += 1) {
          const label = labels[index];
          if (session && session[label.printedKey]) continue;
          if (overlayText) overlayText.textContent = `Printing label ${index + 1} of 2...`;
          const printed = await window.BarcodeDisplay.printBarcode(label.record.barcode, {
            dateTime: label.record.scanDateTime,
            includeDate: label.record.labelType === 'customerKitPartcode',
          });
          if (!printed) throw new Error(`Label ${index + 1} failed to print.`);
          if (session) session[label.printedKey] = true;
        }

        if (printStatus) {
          printStatus.textContent = 'Both barcode labels printed.';
          printStatus.style.color = '#b9f6ca';
        }
        if (button) {
          button.textContent = '2 LABELS PRINTED';
          button.style.display = 'none';
        }
        return true;

      } catch (error) {
        console.error('scanManager._onFinalPassPrint error', error);
        if (printStatus) {
          printStatus.textContent = `Auto-print failed: ${error.message} Check the printer, then retry.`;
          printStatus.style.color = '#ffe082';
        }
        if (button) {
          button.textContent = 'RETRY PRINT 2 LABELS';
          button.style.display = 'inline-block';
        }
        return false;
      } finally {
        if (button) button.disabled = false;
        if (proceedButton) proceedButton.disabled = false;
        if (printOverlay) printOverlay.style.display = 'none';
        if (session) session.printingLabels = false;
      }
    },

    _onFinalPassSave: async function () {
      try {
        const b1 = this.scanSession.generatedBarcode1;
        const b2 = this.scanSession.generatedBarcode2 || b1;
        if (!b1) {
          console.error('scanManager: no generated barcode to save');
          return;
        }

        // Build a log entry compatible with saveScanLogRealtime
        const logEntry = {};
        logEntry.timestamp = b1.scanDateTime || new Date();
        // Primary saved values: two distinct generated codes
        logEntry['Generated code 1'] = b1.barcode;
        logEntry['Generated code 2'] = b2.barcode;
        logEntry['Barcode'] = b1.barcode;
        logEntry['Barcode Formatted'] = b1.barcodeFormatted || '';
        logEntry.matchStatus = 'ALL_FIELDS_MATCHED';
        logEntry.Status = 'SAVED_BARCODE';

        // Capture the last scanned code for the ScannedData column in history logs
        try {
          const seq = this.scanSession._scanSequence || [];
          if (seq.length > 0) {
            logEntry.scannedCode = seq[seq.length - 1].scannedCode || '';
          } else if (this.scanSession._currentScanRecord) {
            logEntry.scannedCode = this.scanSession._currentScanRecord.scannedCode || '';
          }
        } catch (e) {}

        // Include configured fields (try from currentSelectedRow or DOM inputs)
        try {
          (window.settings && window.settings.fields || []).forEach((f) => {
            const header = f.header || f.label || f.id;
            try {
              let val = '';
              if (window.currentSelectedRow && typeof window.getValueFromRow === 'function') {
                val = window.getValueFromRow(window.currentSelectedRow, f.id) || '';
              }
              if (!val) {
                const el = document.getElementById(f.id);
                val = el ? el.value || '' : '';
              }
              logEntry[header] = val;
            } catch (e) {
              logEntry[header] = '';
            }
          });
        } catch (e) {}

        // Call the real-time save helper if available
        if (typeof window.saveScanLogRealtime === 'function') {
          try {
            await window.saveScanLogRealtime(logEntry);
            console.info && console.info('scanManager: autosave completed', logEntry);
          } catch (e) {
            console.error('scanManager: autosave to history failed', e);
          }
        } else {
          console.warn('scanManager: saveScanLogRealtime not available');
        }
      } catch (e) {
        console.error('scanManager._onFinalPassSave error', e);
      }
    },

    _onFinalPassProceed: function () {
      try {
        if (this.scanSession && this.scanSession.printingLabels) return;
        // Hide modal
        this._hideFinalPassModal();
        // Clear any failure record box from previous failed scans
        try { if (typeof window.hideFailureRecordBox === 'function') window.hideFailureRecordBox(); } catch (e) {}
        // Reset session state for next sequential scan
        this.scanSession.matchedFields = new Set();
        this.scanSession._manualActive = null;
        this.scanSession._scanSequence = [];
        this.scanSession._currentScanRecord = null;
        // Clear previously generated barcodes so next session generates fresh ones
        this.scanSession.generatedBarcode1 = null;
        this.scanSession.generatedBarcode2 = null;
        this.scanSession.autoPrintStarted = false;
        this.scanSession.printingLabels = false;
        this.scanSession.printedBarcode1 = false;
        this.scanSession.printedBarcode2 = false;
        // Re-init session target to allow next scan to pick up fresh target (if selection changed)
        try { this.startSessionForCurrentPart(); } catch (e) {}
        // Update UI to show ready/pending first field
        try { this._highlightPendingFields(); } catch (e) {}
        try { this._updatePanelStatus(); } catch (e) {}
        try { this._showReadyState(); } catch (e) {}
        // Broadcast session reset/update to mobile clients
        try {
          const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
          try {
            ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
              selectedRowIndex: window.currentSelectedRowIndex || null,
              requiredFields: this.scanSession.requiredFields || [],
              matchedFields: Array.from(this.scanSession.matchedFields || []),
              activeField: this.scanSession._manualActive || (this.scanSession.requiredFields && this.scanSession.requiredFields[0]) || null
            });
          } catch (e) {}
        } catch (e) {}
      } catch (e) {
        console.error('scanManager._onFinalPassProceed error', e);
      }
    },


    handleScan: async function (scannedCode) {
      try {
        const cleanedCode = scannedCode;
        // Show immediate scanning state in verification UI for each incoming scan
        try { this._updateVerificationUI('SCANNING', cleanedCode, 'scanning'); } catch (e) {}
        if (!cleanedCode) return;

        // Diagnostic logging and sequence tracking for each scan
        try {
          this.scanSession._seqCounter = (this.scanSession._seqCounter || 0) + 1;
          const seqNum = this.scanSession._seqCounter;
          const seqRec = { seq: seqNum, timestamp: new Date(), scannedCode: cleanedCode };
          // attach a temporary current record for enrichment later
          this.scanSession._currentScanRecord = seqRec;
          // NOTE: per configuration, do not emit debug/console logs for intermediate scans here.
        } catch (e) {}

        // Ensure session target
        if (!this.scanSession.targetPart) {
          // attempt to start session from current selection
          this.startSessionForCurrentPart();
          if (!this.scanSession.targetPart) {
            // nothing to match against - fall back to legacy behavior by returning to main handler
            console.log("scanManager: no target part selected, falling back");
            return;
          }
        }

        // If primary/selected part changed since the last scan, reset the session so expected values update.
        try {
          const primaryId = (typeof window.getPrimaryFieldId === 'function' && window.getPrimaryFieldId()) || (window.settings?.primaryFields?.[0]) || '';
          const readPrimaryFromRow = (row) => {
            try {
              if (!row) return '';
              if (typeof window.getPrimaryValue === 'function') return window.getPrimaryValue(row) || '';
              if (typeof window.getValueFromRow === 'function') return window.getValueFromRow(row, primaryId) || '';
              return '';
            } catch (e) { return ''; }
          };

          const currentSelectedPrimary = window.currentSelectedRow ? readPrimaryFromRow(window.currentSelectedRow) : (primaryId ? (document.getElementById(primaryId)?.value || '') : '');
          const sessionPrimary = this.scanSession.targetPart ? readPrimaryFromRow(this.scanSession.targetPart) : '';
          if ((currentSelectedPrimary || '') !== (sessionPrimary || '')) {
            // selection changed -> re-init session to pick up new expected values
            try {
              this.scanSession.targetPart = null;
              this.scanSession.matchedFields = new Set();
              this.scanSession._manualActive = null;
              this.scanSession._scanSequence = [];
              this.startSessionForCurrentPart();
            } catch (e) {
              safeLog.warn && safeLog.warn('scanManager: failed to reset session after selection change', e);
            }
          }
        } catch (e) { /* best-effort */ }

        let required = this.scanSession.requiredFields || [];
        // If required fields are not yet initialized, try to start a session now
        if (!required || required.length === 0) {
          try {
            this.startSessionForCurrentPart();
            required = this.scanSession.requiredFields || [];
            // ensure panel visible
            try { const p = document.getElementById('multi-scan-panel'); if (p) p.style.display = 'block'; } catch(e){}
            try { this._renderPanel(required); this._highlightPendingFields(); } catch(e){}
          } catch (e) { console.warn('scanManager: failed to initialize session on-demand', e); }
        }

        if (!required || required.length === 0) {
          console.log("scanManager: no required fields configured");
          return;
        }

        // If session was flagged as having missing fields, abort and instruct operator
        if (this.scanSession._hasMissingFields) {
          try {
            console.error && console.error('scanManager: cannot proceed with scanning - required fields missing in DOM or settings:', this.scanSession._missingFields || []);
          } catch (e) {}
          return;
        }

        // Determine current active field:
        // - prefer manual active if set and not yet matched
        // - then prefer a DOM element that currently has the `scan-active` class (keeps UI + logic in sync)
        // - fall back to the first required field that is not yet matched
        let currentField = null;
        if (this.scanSession._manualActive && !this.scanSession.matchedFields.has(this.scanSession._manualActive)) {
          currentField = this.scanSession._manualActive;
        } else {
          try {
            // look for an active input element among required fields
            const domActive = (required || []).map(id => document.getElementById(id)).find(el => el && el.classList && el.classList.contains('scan-active'));
            if (domActive && domActive.id && !this.scanSession.matchedFields.has(domActive.id)) {
              currentField = domActive.id;
            } else {
              currentField = required.find((f) => !this.scanSession.matchedFields.has(f));
            }
          } catch (e) {
            currentField = required.find((f) => !this.scanSession.matchedFields.has(f));
          }
        }
        try {
          const fldDef = (window.settings && window.settings.fields || []).find(ff=>ff.id===currentField) || null;
          let fldLabel = fldDef ? fldDef.label : null;
          if (!fldLabel) {
            // Try DOM label fallback
            try {
              const domLabel = document.querySelector(`label[for="${currentField}"]`);
              if (domLabel && domLabel.textContent) fldLabel = domLabel.textContent.trim();
            } catch(e) {}
          }
          if (!fldLabel) fldLabel = currentField;
          // active field determined (no console info emitted per final-only logging policy)
          if (!fldDef) console.warn && console.warn('scanManager: activeField had no matching settings.fields entry', { currentField });
        } catch(e) {}
        if (!currentField) {
          // All matched already
          console.log("scanManager: all fields already matched");
          return;
        }

        // Determine expected value for this field
        let expected = "";
        // If manual active and operator requested using input value, prefer that
        try {
          if (this.scanSession._manualActive === currentField && this.scanSession._forceUseInputValueForActive) {
            const input = document.getElementById(currentField);
            expected = input ? (input.value || '') : (this.scanSession._manualExpected || '');
          } else {
            if (this.scanSession.targetPart) {
              expected = window.getValueFromRow
                ? window.getValueFromRow(this.scanSession.targetPart, currentField)
                : "";
            }
            if (!expected) {
              const input = document.getElementById(currentField);
              expected = input ? input.value : "";
            }
          }
        } catch (e) {
          try { const input = document.getElementById(currentField); expected = input ? input.value : ''; } catch (ee) { expected = ''; }
        }

        try {
          const fld = (window.settings && window.settings.fields || []).find(f=>f.id===currentField) || {};
          // Matching field (silent)
          // enrich current scan record
          try {
            const rec = this.scanSession._currentScanRecord;
            if (rec) {
              rec.fieldId = currentField;
              rec.fieldLabel = fld.label || currentField;
              rec.expected = expected;
            }
          } catch (e) {}
        } catch (e) {}

        const isMatch = this._compare(cleanedCode, expected);
        const scannerInfo = document.getElementById("scan-by")?.value || "";

        // Build a log entry (include labels). Prefer master-data lookup via getValueFromRow,
        // fallback to DOM input value if necessary.
        const logEntry = {
          timestamp: new Date(),
          scannedCode: cleanedCode,
          scannerInfo: scannerInfo,
          matchStatus: isMatch ? "MATCHED_FIELD" : "NOT_MATCHED",
        };
        (window.settings?.fields || []).forEach((field) => {
          let val = "";
          try {
            if (this.scanSession.targetPart && typeof window.getValueFromRow === 'function') {
              val = window.getValueFromRow(this.scanSession.targetPart, field.id) || "";
            }
          } catch (e) { val = ""; }
          if (!val) {
            const input = document.getElementById(field.id);
            if (input) val = input.value || "";
          }
          logEntry[field.label] = val;
        });

        if (isMatch) {
          // Mark this input as passed
          const inp = document.getElementById(currentField);
          if (inp) {
            inp.classList.remove("scan-active", "scan-pending", "scan-failed");
            inp.classList.add("scan-passed");
          }

          // Mark matched and advance
          this.scanSession.matchedFields.add(currentField);
          try { this._highlightPendingFields(); } catch(e) { /* ensure UI reflects new state */ }
          // finalize and store sequence record
          try {
            const rec = this.scanSession._currentScanRecord;
            if (rec) {
              rec.matched = true;
              rec.result = 'MATCHED';
              this.scanSession._scanSequence.push(rec);
              // do not log matched events until final pass
            }
          } catch (e) {}
          // If operator had manually selected this field, clear manual active now
          if (this.scanSession._manualActive === currentField) {
            this.scanSession._manualActive = null;
            // clear manual preference flags
            try { this.scanSession._forceUseInputValueForActive = false; this.scanSession._manualExpected = null; } catch(e){}
          }
          const next = this._advanceToNextField();
          // Broadcast updated session after successful match
          try {
            const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
            try {
              ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
                selectedRowIndex: window.currentSelectedRowIndex || null,
                requiredFields: this.scanSession.requiredFields || [],
                matchedFields: Array.from(this.scanSession.matchedFields || []),
                activeField: next || null
              });
            } catch (e) {}
          } catch (e) {}
          // Intermediate matched field — do not log to console per final-only logging policy.
          // Refresh panel after marking match
          try { this._updatePanelStatus(); } catch (e) {}

          // Update verification UI for this successful intermediate match and clear shortly
          try { this._updateVerificationUI('OK', cleanedCode, 'ok'); this._clearVerificationUI(1000); } catch (e) {}

          // Briefly show PASS on the pass-status element for intermediate matched fields (yellow)
          try {
            const passEl = document.getElementById('pass-status');
            if (passEl) {
              passEl.textContent = 'PENDING';
              passEl.classList.remove('failed');
              passEl.style.background = 'linear-gradient(90deg,#ffd54f,#ffb300)';
              passEl.style.color = '#022';
              // keep yellow pending while scanning; will turn green on final pass
              // do NOT auto-clear to READY here – that happens only after final all-passed
            }
          } catch (e) {}

          // If none left, final PASS
          const allPassed = required.length > 0 && required.every((f) => this.scanSession.matchedFields.has(f));
          if (allPassed) {
            // Clear any failure record box from previous failed scans
            try { if (typeof window.hideFailureRecordBox === 'function') window.hideFailureRecordBox(); } catch (e) {}
            // Show PASS UI similar to legacy behavior
            try {
              document.getElementById("scan-data-value").textContent = cleanedCode;
              document.getElementById("scan-status-value").textContent = "OK";
              document.getElementById("scan-status-value").classList.add("ok");
              document.getElementById("part-code-status-value").textContent = "DATA MATCHED";
              document.getElementById("part-code-status-value").classList.add("ok");
              const passEl = document.getElementById("pass-status");
              passEl.textContent = "All Passed";
              passEl.classList.remove("failed");
              passEl.style.background = 'linear-gradient(90deg,#00c853,#66bb6a)';
              passEl.style.color = '#022';

              // Also update the multi-scan overall indicator to reflect final pass
              try {
                const overall = document.getElementById('multi-scan-overall');
                if (overall) {
                  overall.textContent = 'All Passed';
                  overall.style.background = 'linear-gradient(90deg,#00c853,#66bb6a)';
                  overall.style.color = '#022';
                }
              } catch (e) {}

              // Update scan quantity
              const scanQty = document.getElementById("scan-qty");
              if (scanQty) scanQty.value = String(Number(scanQty.value) + 1).padStart(5, "0");

              // Clear visuals after a short delay for final pass
                setTimeout(() => { try { this._showReadyState(); } catch(e) {} }, 1000);

              // Auto-generate barcodes and save to history
              try {
                try { await this._generateAndDisplayBarcode(); } catch (e) { console.error('generate for autosave failed', e); }
                try { if (typeof this._onFinalPassSave === 'function') await this._onFinalPassSave(); } catch (e) { console.error('autosave failed', e); }
                try {
                  console.info && console.info('scanManager: ALL_FIELDS_MATCHED - sequence:', this.scanSession._scanSequence || []);
                } catch (e) {}
              } catch (e) {
                console.error('final autosave failed', e);
              }
            } catch (e) {
              console.error('Error showing PASS UI:', e);
            }

            // Preserve passed highlights briefly, then show proceed modal so operator can continue
            try { this._updatePanelStatus(); } catch (e) {}
            try { await this._printLabelsAndComplete(); } catch (e) { console.error('failed to print labels and proceed', e); }
            return;
          }

          // Intermediate matches update panel only; do not modify verification UI or emit logs here.

          return;
        } else {
          // Failed to match current field
          // finalize and store failed sequence record (do not emit console logs here; keep error saving unchanged)
          try {
            const rec = this.scanSession._currentScanRecord;
            if (rec) {
              rec.matched = false;
              rec.result = 'NOT_MATCHED';
              this.scanSession._scanSequence.push(rec);
            }
          } catch (e) {}
          try { console.warn && console.warn('scanManager: field NOT_MATCHED', { id: currentField, label: (window.settings && window.settings.fields || []).find(f=>f.id===currentField)?.label || currentField, scanned: cleanedCode, expected }); } catch(e){}
          const inp = document.getElementById(currentField);
          if (inp) {
            inp.classList.remove("scan-active", "scan-pending", "scan-passed");
            inp.classList.add("scan-failed");
            // keep failed field as manual active so operator knows to retry it
            try { this.scanSession._manualActive = currentField; if (window.safeFocus) window.safeFocus(inp); else inp.focus && inp.focus(); } catch (e) {}
            try { this._highlightPendingFields(); } catch(e) {}
          }
          // Update verification UI to show failed scan and clear after error handling
          try { this._updateVerificationUI('FAILED', cleanedCode, 'failed'); this._clearVerificationUI(7000); } catch (e) {}
          // Show FAILED on pass-status so operator knows (red)
          try {
            const passEl = document.getElementById('pass-status');
            if (passEl) {
              passEl.textContent = 'FAILED';
              passEl.classList.add('failed');
              passEl.style.background = 'linear-gradient(90deg,#ff3b30,#ff6b6b)';
              passEl.style.color = '#fff';
            }
          } catch (e) {}
          try { this._updatePanelStatus(); } catch(e) {}

          // Broadcast failure and active field to mobile clients
          try {
            const ipcRenderer = require && require('electron') && require('electron').ipcRenderer;
            try {
              ipcRenderer && ipcRenderer.invoke && ipcRenderer.invoke('broadcast-session-update', {
                selectedRowIndex: window.currentSelectedRowIndex || null,
                requiredFields: this.scanSession.requiredFields || [],
                matchedFields: Array.from(this.scanSession.matchedFields || []),
                activeField: this.scanSession._manualActive || currentField
              });
            } catch (e) {}
          } catch (e) {}

          try {
            // Detailed diagnostic output to help identify why NOT_MATCH occurred
            try {
              const expectedVal = expected || "";
              const scannedVal = cleanedCode || "";
              const expectedNorm = String(expectedVal).normalize('NFKC').trim();
              const scannedNorm = String(scannedVal).normalize('NFKC').trim();
              const expectedCodes = Array.from(expectedNorm).map((c) => c.charCodeAt(0));
              const scannedCodes = Array.from(scannedNorm).map((c) => c.charCodeAt(0));
              // attempt to resolve Excel row index for the current target part
              let excelRowIndex = null;
              try {
                // Prefer an explicitly stored row index on the scan session (set when a master item is selected)
                if (
                  this.scanSession &&
                  typeof this.scanSession.targetPartRowIndex !== 'undefined' &&
                  this.scanSession.targetPartRowIndex !== null
                ) {
                  const idx = Number(this.scanSession.targetPartRowIndex);
                  if (!Number.isNaN(idx) && idx >= 0) excelRowIndex = idx;
                }

                // Fallback to previous behavior only if the explicit index is not available
                if (excelRowIndex === null) {
                  const rawRows = window.masterRawRows || [];
                  if (Array.isArray(this.scanSession.targetPart)) {
                    excelRowIndex = rawRows.findIndex(r => r === this.scanSession.targetPart);
                  } else if (this.scanSession.targetPart) {
                    // try to match by primary value
                    const pid = (typeof window.getPrimaryFieldId === 'function' && window.getPrimaryFieldId()) || (window.settings?.primaryFields?.[0]) || '';
                    if (pid) {
                      const pv = (typeof window.getValueFromRow === 'function') ? window.getValueFromRow(this.scanSession.targetPart, pid) : '';
                      if (pv) {
                        excelRowIndex = rawRows.findIndex(r => {
                          try { return (typeof window.getValueFromRow === 'function' ? window.getValueFromRow(r, pid) : '') === pv; } catch(e) { return false; }
                        });
                      }
                    }
                  }
                }

              } catch (riE) { /* ignore */ }

              // Collect current input values and exact excel row values for diagnostics/logging
              const fieldsList = (window.settings && window.settings.fields) || [];
              const inputsMap = {};
              const excelMap = {};
              const mergedMap = {};
              try {
                fieldsList.forEach((f) => {
                  const label = f.label || f.id || '';
                  const id = f.id || label;
                  const inpEl = document.getElementById(id);
                  const inpVal = inpEl ? (inpEl.value || '') : '';
                  inputsMap[label] = inpVal;
                  let excelVal = '';
                  try {
                    if (excelRowIndex !== null && Array.isArray(window.masterRawRows) && window.masterRawRows[excelRowIndex]) {
                      excelVal = (typeof window.getValueFromRow === 'function') ? (window.getValueFromRow(window.masterRawRows[excelRowIndex], id) || '') : '';
                    } else if (this.scanSession.targetPart) {
                      excelVal = (typeof window.getValueFromRow === 'function') ? (window.getValueFromRow(this.scanSession.targetPart, id) || '') : '';
                    }
                  } catch (e) { excelVal = '' }
                  excelMap[label] = excelVal;
                  mergedMap[label] = excelVal || inpVal || '';
                });
                // include scan-by if present
                try { mergedMap['scan-by'] = document.getElementById('scan-by')?.value || mergedMap['scan-by'] || ''; } catch(e){}
              } catch(e) {}

              console.error('scanManager: NOT_MATCH diagnostic', {
                currentField: currentField,
                expectedRaw: expectedVal,
                expectedNorm: expectedNorm,
                expectedCharCodes: expectedCodes,
                scannedRaw: scannedVal,
                scannedNorm: scannedNorm,
                scannedCharCodes: scannedCodes,
                targetPart: this.scanSession.targetPart || null,
                excelRowIndex: excelRowIndex,
                missingFields: this.scanSession._missingFields || [],
                sessionRequired: this.scanSession.requiredFields || [],
                inputs: inputsMap,
                excelRowValues: excelMap,
                mergedValues: mergedMap
              });
              try {
                if (typeof window.renderFailureRecordBox === 'function') {
                  try {
                    window.renderFailureRecordBox({
                      excelRowIndex: excelRowIndex,
                      mergedValues: mergedMap,
                      excelRowValues: excelMap,
                      inputs: inputsMap,
                      scannedRaw: scannedVal,
                      currentField: currentField,
                      expectedRaw: expectedVal
                    });
                  } catch (e) {}
                }
              } catch (e) {}
              if (!expectedVal) {
                console.error('scanManager: NOT_MATCH reason=EMPTY_EXPECTED for field', currentField);
              } else if (expectedNorm === scannedNorm) {
                console.error('scanManager: NOT_MATCH reason=NORMALIZED_EQUAL_but_raw_differ');
              } else if (expectedNorm.toLowerCase() === scannedNorm.toLowerCase()) {
                console.error('scanManager: NOT_MATCH reason=case_mismatch');
              } else {
                console.error('scanManager: NOT_MATCH reason=value_mismatch');
              }
            } catch (diagE) {
              console.error('scanManager: NOT_MATCH diagnostic failed', diagE);
            }

            try {
              if (typeof window.saveErrorScanLogRealtime === 'function') {
                // Enrich logEntry with best available values (excel -> input -> empty)
                try {
                  const enriched = Object.assign({}, logEntry || {});
                  (Object.keys(mergedMap || {})).forEach((label) => {
                    // use label as column header in exported logs
                    enriched[label] = mergedMap[label];
                  });
                  enriched['Generated code 1'] = cleanedCode || (enriched['Generated code 1'] || '');
                  enriched['Generated code 2'] = cleanedCode || (enriched['Generated code 2'] || enriched['Generated code 1'] || '');
                  enriched['Status'] = 'NOT_MATCHED';
                  // include excel row index for traceability
                  enriched['excelRowIndex'] = excelRowIndex;
                  window.saveErrorScanLogRealtime(enriched);
                } catch (ee) {
                  // fallback to original logEntry if enrichment fails
                  window.saveErrorScanLogRealtime(logEntry);
                }
              }
            } catch (e) { console.error('calling saveErrorScanLogRealtime failed', e); }
          } catch (e) {
            console.error('saveErrorScanLogRealtime failed:', e);
          }

          // Play error sound and visuals
          try {
            const errorSound = document.getElementById("error-sound");
            if (errorSound) {
              errorSound.loop = true;
              errorSound.play();
              setTimeout(() => {
                errorSound.pause();
                errorSound.currentTime = 0;
              }, 6000);
            }
          } catch (e) {
            console.error('Error playing error sound:', e);
          }

          try {
            const blinkOverlay = document.getElementById("blink-overlay");
            if (blinkOverlay) {
              blinkOverlay.style.display = "block";
              setTimeout(() => (blinkOverlay.style.display = "none"), 6000);
            }
          } catch (e) {}

          // Show PIN verification and handle clearing failed state upon success
          try {
            const verified = await window.showPinVerification?.();
            if (verified) {
              // Clear failed indicators
              const failedInp = document.getElementById(currentField);
              if (failedInp) {
                failedInp.classList.remove("scan-failed");
                failedInp.classList.add("scan-pending");
                try { this.scanSession._manualActive = currentField; if (window.safeFocus) window.safeFocus(failedInp); else failedInp.focus && failedInp.focus(); } catch(e) {}
              }
              try { this._showReadyState(); } catch (e) { const passEl = document.getElementById("pass-status"); if (passEl) { passEl.textContent = "READY"; passEl.classList.remove("failed"); } }
              try { this._updatePanelStatus(); } catch(e) {}
            }
          } catch (e) {
            console.error('PIN verification error:', e);
          }

          return;
        }
      } catch (error) {
        console.error("scanManager.handleScan error:", error);
      }
    },
  };

  // Expose globally
  window.scanManager = scanManager;
})();

// Ensure panel exists on initial load so operators and debuggers can see it
try {
  document.addEventListener('DOMContentLoaded', function () {
    try {
      if (window.scanManager && typeof window.scanManager._ensurePanelExists === 'function') {
        window.scanManager._ensurePanelExists();
        const panel = document.getElementById('multi-scan-panel');
        if (panel) {
          // Respect settings when showing the panel on DOMContentLoaded
          try {
            const hide = (window.settings && window.settings.showMultiScanPanel === false);
            panel.style.display = hide ? 'none' : 'block';
          } catch (e) { panel.style.display = 'block'; }
          try {
            const overall = document.getElementById('multi-scan-overall');
            if (overall) overall.textContent = 'No Session';
          } catch (e) {}
        }
      }
    } catch (e) {
      console.error('scanManager: failed creating panel on DOMContentLoaded', e);
    }
  });
} catch (e) {
  /* not critical */
}
