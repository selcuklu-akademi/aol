(function () {
    'use strict';

    // =========================================================================
    // SELÇUKLU AKADEMİ | AÖL ONLİNE SINAV & QUİZ MOTORU (quiz.js)
    // =========================================================================

    const STATS_STORAGE_KEY = 'selcuklu_aol_quiz_stats_v1';
    const QUIZ_OPTIONS = ['A', 'B', 'C', 'D'];
    const TR_STOPWORDS = new Set([
        've', 'ile', 'bir', 'bu', 'şu', 'de', 'da', 'ki', 'mi', 'mı', 'mu', 'mü',
        'için', 'göre', 'olan', 'olarak', 'daha', 'çok', 'en', 'her', 'hem', 'veya',
        'ya', 'ama', 'fakat', 'ancak', 'lakin', 'ise', 'gibi', 'kadar', 'sonra', 'önce',
        'hangisi', 'hangisidir', 'hangileri', 'hangileridir', 'aşağıdakilerden',
        'yukarıdaki', 'aşağıdaki', 'verilen', 'verilmiştir', 'buna', 'doğrudur',
        'yanlıştır', 'değildir', 'olamaz', 'söylenemez', 'ulaşılamaz', 'çıkarılamaz',
        'soru', 'sorular', 'parçaya', 'metne', 'tabloya', 'grafiğe', 'şekle'
    ]);

    const qState = {
        initialized: false,
        // Cached cropped questions per live course uniqueId: { questions: [...], croppedAt }
        cropCache: new Map(),
        // Cached smart sets per subjectKey: { termCount, sets: [...] }
        smartSetCache: new Map(),
        // Per-exam saved in-memory session state: examKey -> { answers, idx, mode, elapsed, completed, snapshot }
        examStates: new Map(),
        // Expanded course folders in sidebar
        expandedFolders: new Set(),
        // Sidebar filter: 'all' | 'selected' | 'multi'
        sidebarFilter: 'all',
        sidebarSearch: '',
        // Active quiz session
        activeQuiz: null, // { examKey, title, subtitle, statKey, isMultiCourse, isRetrySubset, isSmartSet, subjectKey, questions, answers, currentIdx, mode, autoAdvance, elapsedSeconds, countdownSeconds, useCountdown, completed, darkCard }
        timerInterval: null,
        autoAdvanceTimer: null,
        reviewFilter: 'all',
        lightboxZoom: 1,
        // Current active view inside #quiz-studio-shell: 'hub' | 'loading' | 'play' | 'results'
        activeView: 'hub',
        // Locally starred/selected canonical subject keys (synced with host selectedCourseCodes)
        localSelectedKeys: new Set()
    };

    const qEls = {};

    function getBridge() {
        return window.aolAppBridge || null;
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatTime(totalSeconds) {
        const sec = Math.max(0, Math.floor(totalSeconds || 0));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }

    function normalizeTrUpper(str) {
        return String(str || '').trim().toLocaleUpperCase('tr-TR');
    }

    function sanitizeFilename(str) {
        return String(str || 'aol_sinav')
            .replace(/[\\/:*?"<>|]+/g, '_')
            .replace(/\s+/g, '_')
            .replace(/_+/g, '_')
            .slice(0, 80);
    }

    function showToast(msg, type = 'info') {
        const bridge = getBridge();
        if (bridge && typeof bridge.showToast === 'function') {
            bridge.showToast(msg, type);
        }
    }

    function refreshIcons() {
        if (typeof lucide !== 'undefined') {
            try { lucide.createIcons(); } catch (_) {}
        }
    }

    // =========================================================================
    // 1. DERS VE DÖNEM GRUPLAMA (ÇOKLU DÖNEM & KATEGORİZASYON)
    // =========================================================================

    function getCanonicalSubjectKey(course) {
        const code = String(course?.code || '').trim();
        const normName = normalizeTrUpper(course?.name || '')
            .replace(/\(\d{3}\)/g, '')
            .replace(/\bSEÇ\.\s*/g, 'SEÇMELİ ')
            .replace(/\s*[\-–—−\u00AD]+\s*/g, ' ')
            .replace(/\.(\d)/g, '. $1')
            .replace(/\s+/g, ' ')
            .trim();
        return normName || code || String(course?.uniqueId || '');
    }

    function formatTermShortLabel(examTermLabel, fallbackLabel) {
        const raw = String(examTermLabel || '').trim();
        if (!raw) return fallbackLabel || 'Yüklenen Dönem';
        const mDonem = raw.match(/(\d{4})\s*[\-–—]\s*(\d{4}).*?(\d+)\.\s*Dönem/i);
        if (mDonem) return `${mDonem[1]}-${mDonem[2]} ${mDonem[3]}. Dönem`;
        const mEk = raw.match(/(\d{4})\s*[\-–—]\s*(\d{4}).*?Ek\s*Sınav/i);
        if (mEk) return `${mEk[1]}-${mEk[2]} Ek Sınav`;
        const mYear = raw.match(/(\d{4})\s*[\-–—]\s*(\d{4})/);
        if (mYear) return `${mYear[1]}-${mYear[2]} Sınavı`;
        return raw.slice(0, 32);
    }

    function parseTermSortKey(label) {
        const s = String(label || '');
        const ym = s.match(/(\d{4})\s*[\-–—]\s*(\d{4})/);
        const year = ym ? parseInt(ym[1], 10) : 0;
        let term = 0;
        const dm = s.match(/(\d+)\.\s*Dönem/i);
        if (dm) term = parseInt(dm[1], 10);
        else if (/Ek\s*Sınav/i.test(s)) term = 4;
        return year * 10 + term;
    }

    /**
     * Builds unified canonical subject catalog from live uploaded PDFs + imported .aolquiz packages.
     */
    function buildUnifiedCatalog() {
        const bridge = getBridge();
        const hostState = bridge ? bridge.state : null;
        const map = new Map();

        // 1. Live uploaded PDF courses
        if (hostState && Array.isArray(hostState.courses)) {
            for (const c of hostState.courses) {
                const key = getCanonicalSubjectKey(c);
                const docEntry = hostState.pdfDocs[c.docIndex];
                const rawTerm = docEntry?.examTermLabel || '';
                const termLabel = formatTermShortLabel(rawTerm, c.sourceLabel || `PDF ${c.docIndex + 1}`);
                const displayName = bridge && bridge.formatCourseFooterLabel
                    ? bridge.formatCourseFooterLabel(c)
                    : c.name;

                if (!map.has(key)) {
                    map.set(key, {
                        key,
                        code: c.code,
                        name: displayName,
                        rawName: c.name,
                        fullTitle: displayName,
                        terms: []
                    });
                }

                const subj = map.get(key);
                // Avoid duplicate exact same uniqueId
                if (!subj.terms.some(t => t.id === c.uniqueId)) {
                    const curriculumWarn = (bridge && typeof bridge.getCurriculumWarningForCourse === 'function')
                        ? bridge.getCurriculumWarningForCourse(c)
                        : null;
                    subj.terms.push({
                        id: c.uniqueId,
                        sourceType: 'pdf',
                        termLabel,
                        sessionLabel: c.sourceLabel || '',
                        sortKey: parseTermSortKey(termLabel),
                        hostCourse: c,
                        questionCount: Math.max(10, (c.answers || []).length || 10),
                        isHostSelected: hostState.selectedCourseCodes.has(c.uniqueId),
                        curriculumWarn
                    });
                }
            }
        }

        // Sort terms newest first within each subject, then sort subjects by code/name
        const list = Array.from(map.values());
        for (const subj of list) {
            subj.terms.sort((a, b) => {
                if (b.sortKey !== a.sortKey) return b.sortKey - a.sortKey;
                return a.termLabel.localeCompare(b.termLabel, 'tr', { numeric: true });
            });
            subj.isSelected = subj.terms.some(t => t.isHostSelected) || qState.localSelectedKeys.has(subj.key);
        }

        list.sort((a, b) => {
            if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
            const codeDiff = (parseInt(a.code, 10) || 9999) - (parseInt(b.code, 10) || 9999);
            if (codeDiff !== 0) return codeDiff;
            return a.name.localeCompare(b.name, 'tr');
        });

        return list;
    }

    let quizStateSaveTimer = null;

    function scheduleQuizStateSave() {
        const bridge = getBridge();
        if (!bridge || typeof bridge.saveQuizStateToIdb !== 'function') return;
        if (quizStateSaveTimer) clearTimeout(quizStateSaveTimer);
        quizStateSaveTimer = setTimeout(() => {
            quizStateSaveTimer = null;
            const payload = {
                version: 1,
                updatedAt: Date.now(),
                examStates: Array.from(qState.examStates.entries()),
                localSelectedKeys: Array.from(qState.localSelectedKeys),
                sidebarFilter: qState.sidebarFilter
            };
            bridge.saveQuizStateToIdb(payload);
        }, 350);
    }

    async function restoreQuizStateFromIdb() {
        const bridge = getBridge();
        if (!bridge || typeof bridge.loadQuizStateFromIdb !== 'function') return;
        try {
            const saved = await bridge.loadQuizStateFromIdb();
            if (!saved) return;
            if (Array.isArray(saved.examStates)) {
                qState.examStates = new Map(saved.examStates);
            }
            if (Array.isArray(saved.localSelectedKeys)) {
                qState.localSelectedKeys = new Set(saved.localSelectedKeys);
            }
            if (saved.sidebarFilter === 'all' || saved.sidebarFilter === 'selected' || saved.sidebarFilter === 'multi') {
                qState.sidebarFilter = saved.sidebarFilter;
            }
            if (qState.initialized) {
                renderSidebar();
                if (qState.activeView === 'hub' || !qState.activeQuiz) {
                    renderHubView();
                }
            }
        } catch (_) {}
    }

    function updateOfflineBadge() {
        const badge = document.getElementById('quiz-offline-badge');
        if (!badge) return;
        const bridge = getBridge();
        const info = bridge && typeof bridge.getWorkspaceStorageInfo === 'function'
            ? bridge.getWorkspaceStorageInfo()
            : null;
        if (!info || !info.savedOffline || info.pdfCount === 0) {
            badge.classList.add('hidden');
            return;
        }
        const mb = info.totalBytes > 0 ? ` • ${(info.totalBytes / (1024 * 1024)).toFixed(1)} MB` : '';
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            badge.textContent = `✈️ Çevrimdışı Mod • ${info.pdfCount} PDF Hazır`;
            badge.className = 'text-[10.5px] font-bold px-2 py-0.5 rounded-md bg-amber-300/25 text-amber-100 border border-amber-200/40';
        } else {
            badge.textContent = `💾 Çevrimdışı Hazır • ${info.pdfCount} PDF${mb}`;
            badge.className = 'text-[10.5px] font-bold px-2 py-0.5 rounded-md bg-sky-400/20 text-sky-100 border border-sky-300/35';
        }
        badge.classList.remove('hidden');
    }

    function toggleSubjectSelected(subjectKey) {
        const bridge = getBridge();
        const catalog = buildUnifiedCatalog();
        const subj = catalog.find(s => s.key === subjectKey);
        if (!subj) return;

        const currentlySelected = subj.isSelected;
        const pdfTerms = subj.terms.filter(t => t.sourceType === 'pdf');

        if (currentlySelected) {
            qState.localSelectedKeys.delete(subjectKey);
            if (bridge && pdfTerms.length > 0) {
                for (const t of pdfTerms) {
                    if (bridge.state.selectedCourseCodes.has(t.id)) {
                        bridge.toggleCourseSelection(t.id);
                    }
                }
            }
        } else {
            qState.localSelectedKeys.add(subjectKey);
            if (bridge && pdfTerms.length > 0) {
                // Select newest term in host builder if none selected yet
                const anyHostSel = pdfTerms.some(t => bridge.state.selectedCourseCodes.has(t.id));
                if (!anyHostSel) {
                    bridge.toggleCourseSelection(pdfTerms[0].id);
                }
            }
        }

        renderSidebar();
        if (qState.activeView === 'hub') renderHubView();
        scheduleQuizStateSave();
    }

    // =========================================================================
    // 2. AÖL 3-SÜTUNLU AKILLI SORU KESİM MOTORU (TALEP ANINDA & MÜREKKEP BAZLI)
    // =========================================================================

    function cleanCanvasForQuiz(ctx, width, height, isLayerStripped) {
        const imgData = ctx.getImageData(0, 0, width, height);
        const data = imgData.data;
        const gamma = 1.24;

        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;

            if (isLayerStripped) {
                if (lum > 240) {
                    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
                } else {
                    const adj = Math.max(0, Math.min(255, Math.round(Math.pow(lum / 255, gamma) * 255)));
                    data[i] = adj; data[i + 1] = adj; data[i + 2] = adj;
                }
            } else {
                const maxGB = Math.max(g, b);
                const minC = Math.min(r, g, b);
                const avgGB = (g + b) * 0.5;
                const isPinkOrRed =
                    ((r - maxGB) > 20 && r > 95 && avgGB > 85) ||
                    (r > 155 && (r - avgGB) > 8 && minC > 110) ||
                    (r > 130 && (r - minC) > 12 && lum > 140);
                const isFaintGray = (lum > 218 && Math.abs(r - g) < 12 && Math.abs(g - b) < 12);

                if (isPinkOrRed) {
                    const restored = avgGB > 205 ? 255 : Math.min(255, Math.round(avgGB * 1.05));
                    data[i] = restored; data[i + 1] = restored; data[i + 2] = restored;
                } else if (isFaintGray) {
                    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
                } else {
                    const adj = Math.max(0, Math.min(255, Math.round(Math.pow(lum / 255, gamma) * 255)));
                    data[i] = adj; data[i + 1] = adj; data[i + 2] = adj;
                }
            }
        }
        ctx.putImageData(imgData, 0, 0);
    }

    /**
     * Surgically erases ONLY the two continuous vertical column divider lines (~34.2% & ~65.8% of width),
     * leaving internal tables, charts, and diagrams 100% untouched.
     */
    function eraseThreeColDividers(srcCanvas, topSafeY, bottomSafeY) {
        const w = srcCanvas.width;
        const h = srcCanvas.height;
        const yStart = Math.max(0, Math.floor(topSafeY));
        const yEnd = Math.min(h - 1, Math.ceil(bottomSafeY));
        const scanH = yEnd - yStart;
        if (scanH <= 80) return [Math.round(w * 0.342), Math.round(w * 0.658)];

        const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
        const detectedXs = [];

        const bands = [
            { centerRatio: 0.338, minR: 0.300, maxR: 0.380 },
            { centerRatio: 0.652, minR: 0.618, maxR: 0.700 }
        ];

        for (const band of bands) {
            const xStart = Math.floor(w * band.minR);
            const xEnd = Math.ceil(w * band.maxR);
            const scanW = xEnd - xStart + 1;
            const img = ctx.getImageData(xStart, yStart, scanW, scanH);
            const data = img.data;
            const minRunLen = Math.max(140, Math.floor(scanH * 0.38));
            const colRuns = [];

            for (let x = 0; x < scanW; x++) {
                let curRun = 0;
                let maxRun = 0;
                let gap = 0;
                for (let y = 0; y < scanH; y++) {
                    const idx = (y * scanW + x) * 4;
                    const isDark = data[idx] < 225 || data[idx + 1] < 225 || data[idx + 2] < 225;
                    if (isDark) {
                        curRun++;
                        gap = 0;
                        if (curRun > maxRun) maxRun = curRun;
                    } else if (curRun > 0 && gap < 3) {
                        gap++;
                        curRun++;
                    } else {
                        curRun = 0;
                        gap = 0;
                    }
                }
                if (maxRun >= minRunLen) {
                    colRuns.push({ absX: xStart + x, maxRun });
                }
            }

            if (colRuns.length === 0) {
                detectedXs.push(Math.round(w * band.centerRatio));
                continue;
            }

            const clusters = [];
            for (const c of colRuns) {
                const last = clusters[clusters.length - 1];
                if (last && c.absX - last.endX <= 3) {
                    last.endX = c.absX;
                    if (c.maxRun > last.bestRun) last.bestRun = c.maxRun;
                } else {
                    clusters.push({ startX: c.absX, endX: c.absX, bestRun: c.maxRun });
                }
            }

            const valid = clusters.filter(cl => (cl.endX - cl.startX + 1) <= 12);
            if (valid.length === 0) {
                detectedXs.push(Math.round(w * band.centerRatio));
                continue;
            }

            const idealX = w * band.centerRatio;
            valid.sort((a, b) => {
                if (Math.abs(b.bestRun - a.bestRun) > 50) return b.bestRun - a.bestRun;
                return Math.abs((a.startX + a.endX) / 2 - idealX) - Math.abs((b.startX + b.endX) / 2 - idealX);
            });

            const chosen = valid[0];
            const minX = Math.max(0, chosen.startX - 2);
            const maxX = Math.min(w - 1, chosen.endX + 2);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(minX, yStart, maxX - minX + 1, scanH);
            detectedXs.push(Math.round((chosen.startX + chosen.endX) / 2));
        }

        return detectedXs;
    }

    function cropQuestionInkAware(srcCanvas, colMinX, colMaxX, bandTop, hardFloorY, textMaxBottomY, scale, padOpts = null) {
        const x0 = Math.max(0, Math.floor(colMinX));
        const x1 = Math.min(srcCanvas.width, Math.ceil(colMaxX));
        const y0 = Math.max(0, Math.floor(bandTop));
        const y1 = Math.min(srcCanvas.height, Math.ceil(hardFloorY));
        const w0 = x1 - x0;
        const h0 = y1 - y0;
        if (w0 <= 16 || h0 <= 16) return null;

        const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
        const region = ctx.getImageData(x0, y0, w0, h0);
        const d = region.data;

        const rowHasInk = new Uint8Array(h0);
        let firstInkRelY = -1;

        for (let y = 0; y < h0; y++) {
            const rowOff = y * w0 * 4;
            let darkPixels = 0;
            for (let x = 0; x < w0; x++) {
                const idx = rowOff + x * 4;
                if (d[idx] < 235 || d[idx + 1] < 235 || d[idx + 2] < 235) {
                    darkPixels++;
                    if (darkPixels >= 3) break;
                }
            }
            if (darkPixels >= 3) {
                rowHasInk[y] = 1;
                if (firstInkRelY === -1) firstInkRelY = y;
            }
        }

        if (firstInkRelY === -1) return null;

        const textMaxRelY = Math.max(firstInkRelY, Math.min(h0 - 1, Math.ceil(textMaxBottomY - y0)));
        const maxGap = Math.round(48 * scale);

        let lastInkRelY = firstInkRelY;
        for (let y = firstInkRelY; y < h0; y++) {
            if (rowHasInk[y]) {
                if (y <= textMaxRelY + Math.round(16 * scale) || (y - lastInkRelY) <= maxGap) {
                    lastInkRelY = y;
                }
            }
        }

        let cropBottomRelY = Math.min(h0 - 1, Math.max(lastInkRelY, textMaxRelY) + Math.round(10 * scale));
        const reqWhite = Math.max(8, Math.round(9 * scale));
        if (rowHasInk[cropBottomRelY]) {
            let whiteStreak = 0;
            let scanY = cropBottomRelY;
            while (scanY < h0 - 1 && whiteStreak < reqWhite) {
                scanY++;
                if (rowHasInk[scanY]) whiteStreak = 0;
                else whiteStreak++;
            }
            cropBottomRelY = Math.min(h0 - 1, scanY);
        }

        const cropTopRelY = Math.max(0, firstInkRelY - Math.round(6 * scale));
        if (cropBottomRelY <= cropTopRelY + 6) return null;

        // Edge safeguard: wipe any stray thin vertical column divider line at outer 3.5% edges
        const sliceH = cropBottomRelY - cropTopRelY + 1;
        const edgeBand = Math.max(8, Math.min(22, Math.floor(w0 * 0.035)));
        const minLineSpan = Math.floor(sliceH * 0.55);

        const eraseEdgeLines = (xs, xe) => {
            const tall = new Uint8Array(w0);
            for (let x = xs; x <= xe; x++) {
                let dark = 0;
                for (let y = cropTopRelY; y <= cropBottomRelY; y++) {
                    const idx = (y * w0 + x) * 4;
                    if (d[idx] < 225 || d[idx + 1] < 225 || d[idx + 2] < 225) dark++;
                }
                if (dark >= minLineSpan) tall[x] = 1;
            }
            let x = xs;
            while (x <= xe) {
                if (!tall[x]) { x++; continue; }
                let runEnd = x;
                while (runEnd + 1 <= xe && tall[runEnd + 1]) runEnd++;
                if (runEnd - x + 1 <= 7) {
                    const ex0 = Math.max(0, x - 2);
                    const ex1 = Math.min(w0 - 1, runEnd + 2);
                    for (let y = cropTopRelY; y <= cropBottomRelY; y++) {
                        const rowOff = y * w0 * 4;
                        for (let ex = ex0; ex <= ex1; ex++) {
                            const idx = rowOff + ex * 4;
                            d[idx] = 255; d[idx + 1] = 255; d[idx + 2] = 255; d[idx + 3] = 255;
                        }
                    }
                }
                x = runEnd + 1;
            }
        };

        eraseEdgeLines(0, Math.min(w0 - 1, edgeBand));
        eraseEdgeLines(Math.max(0, w0 - 1 - edgeBand), w0 - 1);

        // Tight 4-sided ink trim
        let tightTop = cropBottomRelY;
        let tightBottom = cropTopRelY;
        let tightLeft = w0;
        let tightRight = -1;

        for (let y = cropTopRelY; y <= cropBottomRelY; y++) {
            const rowOff = y * w0 * 4;
            for (let x = 0; x < w0; x++) {
                const idx = rowOff + x * 4;
                if (d[idx] < 235 || d[idx + 1] < 235 || d[idx + 2] < 235) {
                    if (y < tightTop) tightTop = y;
                    if (y > tightBottom) tightBottom = y;
                    if (x < tightLeft) tightLeft = x;
                    if (x > tightRight) tightRight = x;
                }
            }
        }

        if (tightRight < tightLeft || tightBottom < tightTop) return null;

        const srcW = tightRight - tightLeft + 1;
        const srcH = tightBottom - tightTop + 1;
        const padX = (padOpts && Number.isFinite(padOpts.padX)) ? padOpts.padX : 14;
        const padY = (padOpts && Number.isFinite(padOpts.padY)) ? padOpts.padY : 12;

        const temp = document.createElement('canvas');
        temp.width = w0;
        temp.height = h0;
        temp.getContext('2d').putImageData(region, 0, 0);

        const out = document.createElement('canvas');
        out.width = srcW + padX * 2;
        out.height = srcH + padY * 2;
        const octx = out.getContext('2d');
        octx.fillStyle = '#ffffff';
        octx.fillRect(0, 0, out.width, out.height);
        octx.drawImage(temp, tightLeft, tightTop, srcW, srcH, padX, padY, srcW, srcH);
        return out.toDataURL('image/png');
    }

    /**
     * Extracts & crops all questions (1..10) of a single AÖL course on demand.
     * Uses cached result if already cropped.
     */
    async function cropCourseQuestions(course, termLabel, opts = {}) {
        if (!course) return [];
        const scale = (opts && Number(opts.scale) > 0) ? Number(opts.scale) : 2.4;
        const tightPad = !!(opts && opts.tightPad);
        const matchA4Scale = !!(opts && opts.matchA4Scale);
        const cacheKey = `${course.uniqueId}@${scale.toFixed(2)}${tightPad ? ':tight' : ''}${matchA4Scale ? ':a4' : ''}`;
        if (qState.cropCache.has(cacheKey)) {
            return qState.cropCache.get(cacheKey);
        }

        const bridge = getBridge();
        if (!bridge) return [];
        const hostState = bridge.state;

        // MEB orijinal PDF'leri 552.8pt (195mm) genişliğindedir; A4 (595pt) temiz dizgide birebir aynı punto için
        // PDF.js'i doğrudan hedef piksel ölçeğinde (scale * 595 / pageW) vektörden render et (1:1 keskinlik, sıfır büyütme bulanıklığı)
        let renderScale = scale;
        let a4Boost = 1;
        if (matchA4Scale && course.pages && course.pages.length > 0) {
            const firstPInfo = hostState.pageTexts[course.pages[0] - 1];
            if (firstPInfo && firstPInfo.width > 400 && firstPInfo.width < 580) {
                a4Boost = Math.min(1.08, 595 / firstPInfo.width);
                renderScale = scale * a4Boost;
            }
        }
        const padOpts = tightPad ? { padX: Math.max(2, Math.round(renderScale)), padY: Math.max(2, Math.round(renderScale)) } : null;

        const getCol = (x, W) => {
            if (x < W * 0.342) return 0;
            if (x < W * 0.658) return 1;
            return 2;
        };

        // 1. Render all pages belonging to this course (usually 1 or 2 pages)
        const renderedPages = new Map();
        for (const gp of course.pages) {
            const pInfo = hostState.pageTexts[gp - 1];
            const pMeta = hostState.pageMap[gp - 1];
            const pdfPage = await bridge.getPdfPage(gp);
            if (!pInfo || !pdfPage) continue;

            const viewport = pdfPage.getViewport({ scale: renderScale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await pdfPage.render({ canvasContext: ctx, viewport }).promise;

            cleanCanvasForQuiz(ctx, canvas.width, canvas.height, !!(pMeta && pMeta.watermarkStripped));

            // Wipe top header & bottom footer cleanly
            const topWipe = Math.round(37 * renderScale);
            const botWipe = Math.round(45 * renderScale);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, topWipe);
            ctx.fillRect(0, canvas.height - botWipe, canvas.width, botWipe);

            // Wipe "1. OTURUM" / "TEST BİTTİ" artifacts
            const scaleX = canvas.width / pInfo.width;
            const scaleY = canvas.height / pInfo.height;
            for (const it of pInfo.items) {
                if (it.topY < 75 && /OTURUM/i.test(it.str)) {
                    const ew = it.width > 0 ? it.width : it.str.length * 9;
                    ctx.fillRect(Math.max(0, (it.x - 16) * scaleX), Math.max(0, (it.topY - 12) * scaleY), (ew + 32) * scaleX, 18 * scaleY);
                }
                if (/TEST\s*BİTTİ|CEVAPLARINIZI|KONTROL\s*EDİNİZ/i.test(it.str)) {
                    const ew = it.width > 0 ? it.width : it.str.length * 8;
                    ctx.fillRect(Math.max(0, (it.x - 18) * scaleX), Math.max(0, (it.topY - 13) * scaleY), Math.max(85 * scaleX, (ew + 36) * scaleX), 24 * scaleY);
                }
            }

            const [div1X, div2X] = eraseThreeColDividers(canvas, topWipe, canvas.height - botWipe);

            renderedPages.set(gp, {
                canvas,
                pInfo,
                scaleX,
                scaleY,
                div1Pt: div1X / scaleX,
                div2Pt: div2X / scaleX,
                colPxBounds: [
                    [0, div1X],
                    [div1X, div2X],
                    [div2X, canvas.width]
                ]
            });
        }

        // 2. Collect text tokens strictly inside the course's reading-order span
        const spanTokens = [];
        for (const gp of course.pages) {
            const rp = renderedPages.get(gp);
            if (!rp) continue;
            const { pInfo } = rp;
            const W = pInfo.width;
            const H = pInfo.height;
            const d1 = rp.div1Pt || (W * 0.338);
            const d2 = rp.div2Pt || (W * 0.652);

            for (const it of pInfo.items) {
                if (it.topY < 38 || it.topY > H - 46) continue;
                // Her sayfanın gerçek dikey sütun çizgisini (tek/çift sayfa cilt kaymasına göre) kullan
                const col = (it.x < d1) ? 0 : (it.x < d2 ? 1 : 2);

                // Respect exact course start boundary
                if (gp === course.startPage) {
                    if (col < course.startCol) continue;
                    // Skip the course header box itself (approx 22pt below startTopY)
                    if (col === course.startCol && it.topY < course.startTopY + 14) continue;
                }
                // Respect exact course end boundary
                if (gp === course.endPage) {
                    if (col > course.endCol) continue;
                    if (col === course.endCol && it.topY >= course.endTopY - 14) continue;
                }

                spanTokens.push({
                    gp,
                    col,
                    str: it.str,
                    x: it.x,
                    endX: it.x + (it.width > 0 ? it.width : Math.max(4, it.str.length * 4.8)),
                    topY: it.topY,
                    pageW: W,
                    pageH: H
                });
            }
        }

        // 3. Group tokens into rows per (gp, col) and find column left anchors
        const colSlots = [];
        for (const gp of course.pages) {
            for (let col = 0; col < 3; col++) {
                if (gp === course.startPage && col < course.startCol) continue;
                if (gp === course.endPage && col > course.endCol) continue;

                const items = spanTokens
                    .filter(t => t.gp === gp && t.col === col)
                    .sort((a, b) => (Math.abs(a.topY - b.topY) <= 4 ? a.x - b.x : a.topY - b.topY));

                if (items.length === 0) continue;

                // Merge tokens on the same visual row
                const rows = [];
                for (const it of items) {
                    const lastRow = rows[rows.length - 1];
                    if (lastRow && Math.abs(lastRow.topY - it.topY) <= 4.5) {
                        lastRow.items.push(it);
                        lastRow.minX = Math.min(lastRow.minX, it.x);
                    } else {
                        rows.push({
                            gp,
                            col,
                            topY: it.topY,
                            minX: it.x,
                            items: [it]
                        });
                    }
                }
                for (const row of rows) {
                    row.items.sort((a, b) => a.x - b.x);
                    row.text = row.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim();
                    row.first = row.items[0];
                }

                // Estimate column left-edge X (minimum X of non-header items)
                const xs = rows.map(r => r.minX).sort((a, b) => a - b);
                const colAnchorX = xs[Math.min(1, xs.length - 1)] ?? xs[0];

                colSlots.push({ gp, col, rows, colAnchorX, pageH: items[0].pageH });
            }
        }

        // 4. Identify candidate question starts in strict reading order
        const rawCandidates = [];
        for (const slot of colSlots) {
            for (let ri = 0; ri < slot.rows.length; ri++) {
                const row = slot.rows[ri];
                const txt = row.text;

                // Reject range instruction lines like "1-3. soruları..." or "8 - 10. sorularda..."
                if (/^\d+\s*[\-–—]\s*\d+\.\s*soru/i.test(txt)) continue;

                // Match "1.", "2.", ..., "20." at the very start of the row
                let qNum = null;
                const m1 = txt.match(/^([1-9]|1[0-9]|20)\.(?:\s|$)/);
                if (m1) {
                    qNum = parseInt(m1[1], 10);
                } else if (/^([1-9]|1[0-9]|20)$/.test(row.first.str) && row.items[1] && row.items[1].str.startsWith('.')) {
                    qNum = parseInt(row.first.str, 10);
                }

                if (qNum !== null) {
                    // Must sit near the column's left edge (eliminates indented tables/lists inside questions)
                    const dx = row.first.x - slot.colAnchorX;
                    if (dx <= 26) {
                        rawCandidates.push({
                            qNum,
                            gp: slot.gp,
                            col: slot.col,
                            topY: row.topY,
                            rowIdx: ri,
                            slot
                        });
                    }
                }
            }
        }

        // 5. Pick best strictly increasing sequence 1..N (handles stray "1." or "2." inside math/history prompts)
        const expectedCount = Math.max(10, (course.answers || []).length || 10);
        const picked = [];
        let lastQ = 0;
        for (let i = 0; i < rawCandidates.length; i++) {
            const cand = rawCandidates[i];
            if (cand.qNum === lastQ + 1) {
                picked.push(cand);
                lastQ = cand.qNum;
            } else if (cand.qNum > lastQ + 1 && cand.qNum <= expectedCount) {
                // Only jump if no missed intermediate number appears later
                const missingNum = lastQ + 1;
                const appearsLater = rawCandidates.slice(i + 1).some(c => c.qNum === missingNum);
                if (!appearsLater) {
                    picked.push(cand);
                    lastQ = cand.qNum;
                }
            }
        }

        // Answer lookup map from host course.answers
        const ansMap = new Map();
        for (const a of (course.answers || [])) {
            ansMap.set(Number(a.q), String(a.ans || '').trim().toUpperCase());
        }

        // Detect shared passage instruction rows (e.g. "1-3. soruları aşağıdaki parçaya göre...")
        // Exclude generic foreign-language fill-in-the-blank range instructions (e.g. "1 - 9. sorularda boş bırakılan yere/yerlere...")
        const sharedPassages = [];
        const ignoredRangeBoxes = [];
        for (const slot of colSlots) {
            for (let ri = 0; ri < slot.rows.length; ri++) {
                const m = slot.rows[ri].text.match(/^(\d+)\s*[\-–—]\s*(\d+)\.\s*soru/i);
                if (m) {
                    const fromQ = parseInt(m[1], 10);
                    const toQ = parseInt(m[2], 10);
                    const nextQRow = picked.find(p => p.gp === slot.gp && p.col === slot.col && p.topY > slot.rows[ri].topY);
                    if (nextQRow && toQ >= fromQ) {
                        const blockRows = slot.rows.filter(r => r.topY >= slot.rows[ri].topY - 1 && r.topY < nextQRow.topY - 6);
                        const blockTxt = blockRows.map(r => r.text).join(' ').replace(/\s+/g, ' ').trim();
                        const isGenericFill =
                            /boş\s*bırakılan\s*yere|uygun\s*gelen\s*kelime\s*ya\s*da\s*ifadeyi|doğru\s*seçeneği\s*işaretleyiniz/i.test(blockTxt)
                            && !/metne|parçaya|tabloya|grafiğe|diyaloğa|şiire|haritaya|görsele|aşağıdaki\s+(metin|parça|tablo|grafik|diyalog|şiir)/i.test(blockTxt);

                        if (isGenericFill) {
                            const lastBlockRow = blockRows[blockRows.length - 1] || slot.rows[ri];
                            ignoredRangeBoxes.push({
                                fromQ,
                                toQ,
                                gp: slot.gp,
                                col: slot.col,
                                topY: slot.rows[ri].topY,
                                bottomY: lastBlockRow.topY + 10
                            });
                        } else {
                            sharedPassages.push({
                                fromQ,
                                toQ,
                                gp: slot.gp,
                                col: slot.col,
                                topY: slot.rows[ri].topY,
                                endY: nextQRow.topY - 13
                            });
                        }
                    }
                }
            }
        }

        // 6. Crop each detected question cleanly
        const questions = [];
        const courseShort = bridge.formatCourseFooterLabel ? bridge.formatCourseFooterLabel(course) : course.name;

        for (let i = 0; i < picked.length; i++) {
            const cur = picked[i];
            const rp = renderedPages.get(cur.gp);
            if (!rp) continue;

            const { canvas, pInfo, scaleY, colPxBounds } = rp;
            const [colMinX, colMaxX] = colPxBounds[cur.col];

            // Compute top boundary in PDF points
            let bandTopPt = cur.topY - 12;
            // If this is the start of a shared passage (e.g. Q1 of "1-3. soruları..."), include the passage above it!
            const matchingPassage = sharedPassages.find(sp => sp.fromQ === cur.qNum && sp.gp === cur.gp && sp.col === cur.col);
            if (matchingPassage) {
                bandTopPt = matchingPassage.topY - 10;
            } else {
                // If a generic foreign-language instruction box sits right above this question, stay strictly below its bottom border
                const boxAbove = ignoredRangeBoxes.find(b => b.gp === cur.gp && b.col === cur.col && b.topY < cur.topY && (cur.topY - b.bottomY) < 28);
                if (boxAbove) {
                    bandTopPt = Math.max(bandTopPt, Math.min(cur.topY - 9, boxAbove.bottomY + 3));
                }
            }
            if (cur.gp === course.startPage && cur.col === course.startCol) {
                bandTopPt = Math.max(bandTopPt, course.startTopY + 12);
            }
            bandTopPt = Math.max(38, bandTopPt);

            // Compute hard floor in PDF points
            const nextInSameCol = picked.find((p, idx) => idx > i && p.gp === cur.gp && p.col === cur.col);
            let hardFloorPt = pInfo.height - 46;
            if (nextInSameCol) {
                // Check if there is a shared passage or generic instruction box right before nextInSameCol
                const nextPassage = sharedPassages.find(sp => sp.fromQ === nextInSameCol.qNum && sp.gp === cur.gp && sp.col === cur.col);
                const nextIgnoredBox = ignoredRangeBoxes.find(b => b.gp === cur.gp && b.col === cur.col && b.topY > cur.topY && b.topY < nextInSameCol.topY);
                const nextBoundaryY = nextPassage
                    ? nextPassage.topY
                    : (nextIgnoredBox ? nextIgnoredBox.topY : nextInSameCol.topY);
                hardFloorPt = nextBoundaryY - 11;
            } else if (cur.gp === course.endPage && cur.col === course.endCol) {
                hardFloorPt = Math.min(hardFloorPt, course.endTopY - 16);
            }

            // Also stop above any mid-column "TEST BİTTİ. CEVAPLARINIZI KONTROL EDİNİZ." notice
            const testBittiRow = cur.slot.rows.find(r => r.topY > cur.topY && r.topY < hardFloorPt && /TEST\s*BİTTİ|CEVAPLARINIZI\s*KONTROL\s*EDİNİZ/i.test(r.text));
            if (testBittiRow) {
                hardFloorPt = Math.min(hardFloorPt, testBittiRow.topY - 12);
            }

            // Gather text tokens strictly inside this question's vertical band
            const qRows = cur.slot.rows.filter(r =>
                r.topY >= bandTopPt - 2
                && r.topY <= hardFloorPt + 2
                && !/TEST\s*BİTTİ|CEVAPLARINIZI\s*KONTROL\s*EDİNİZ/i.test(r.text)
            );
            const textMaxBottomPt = qRows.length > 0
                ? Math.max(...qRows.map(r => r.topY + 12))
                : Math.min(hardFloorPt, bandTopPt + 90);

            const rawText = qRows.map(r => r.text).join(' ').replace(/\s+/g, ' ').trim();
            // Stem text excludes the leading "1." and trailing options for cleaner similarity matching
            const stemText = rawText
                .replace(/^\d{1,2}\.\s*/, '')
                .replace(/\s+[A-D]\)\s+.*$/, '')
                .trim() || rawText;

            const imageDataUrl = cropQuestionInkAware(
                canvas,
                colMinX + 2,
                colMaxX - 2,
                bandTopPt * scaleY,
                hardFloorPt * scaleY,
                textMaxBottomPt * scaleY,
                renderScale,
                padOpts
            );

            if (!imageDataUrl) continue;

            // If this question belongs to a shared passage (e.g., Q2 or Q3 of 1-3) on the same page, attach passage crop!
            let passageDataUrl = null;
            const parentPassage = sharedPassages.find(sp => cur.qNum > sp.fromQ && cur.qNum <= sp.toQ);
            if (parentPassage) {
                const prp = renderedPages.get(parentPassage.gp);
                if (prp) {
                    const [pMinX, pMaxX] = prp.colPxBounds[parentPassage.col];
                    passageDataUrl = cropQuestionInkAware(
                        prp.canvas,
                        pMinX + 2,
                        pMaxX - 2,
                        Math.max(38, parentPassage.topY - 10) * prp.scaleY,
                        parentPassage.endY * prp.scaleY,
                        parentPassage.endY * prp.scaleY,
                        renderScale,
                        padOpts
                    );
                }
            }

            const rawAns = ansMap.get(cur.qNum) || '';
            const isCancelled = /İPTAL|IPTAL/i.test(rawAns);
            const correctAnswer = QUIZ_OPTIONS.includes(rawAns) ? rawAns : (isCancelled ? 'İPTAL' : null);

            questions.push({
                id: `${course.uniqueId}_q${cur.qNum}`,
                number: cur.qNum,
                displayNumber: cur.qNum,
                courseCode: course.code,
                courseName: courseShort,
                termLabel: termLabel || course.sourceLabel || '',
                correctAnswer,
                imageDataUrl,
                passageDataUrl,
                cropScale: scale,
                renderScale,
                a4Boost,
                stemText,
                rawText
            });
        }

        // Fallback: if sequential detection found < 3 questions on an unusual scanned PDF, crop full course columns cleanly
        if (questions.length === 0) {
            let fallbackNum = 1;
            for (const gp of course.pages) {
                const rp = renderedPages.get(gp);
                if (!rp) continue;
                for (let col = 0; col < 3; col++) {
                    if (gp === course.startPage && col < course.startCol) continue;
                    if (gp === course.endPage && col > course.endCol) continue;
                    const [colMinX, colMaxX] = rp.colPxBounds[col];
                    const topPt = (gp === course.startPage && col === course.startCol) ? Math.max(38, course.startTopY) : 38;
                    const botPt = (gp === course.endPage && col === course.endCol) ? Math.min(rp.pInfo.height - 46, course.endTopY - 12) : (rp.pInfo.height - 46);
                    const imgUrl = cropQuestionInkAware(rp.canvas, colMinX + 2, colMaxX - 2, topPt * rp.scaleY, botPt * rp.scaleY, botPt * rp.scaleY, scale);
                    if (imgUrl) {
                        const rawAns = ansMap.get(fallbackNum) || '';
                        questions.push({
                            id: `${course.uniqueId}_fb${fallbackNum}`,
                            number: fallbackNum,
                            displayNumber: fallbackNum,
                            courseCode: course.code,
                            courseName: courseShort,
                            termLabel: termLabel || '',
                            correctAnswer: QUIZ_OPTIONS.includes(rawAns) ? rawAns : null,
                            imageDataUrl: imgUrl,
                            passageDataUrl: null,
                            cropScale: scale,
                            stemText: '',
                            rawText: ''
                        });
                        fallbackNum++;
                    }
                }
            }
        }

        qState.cropCache.set(cacheKey, questions);
        return questions;
    }

    async function resolveTermQuestions(term) {
        if (term.sourceType === 'package') {
            return (term.questions || []).map((q, idx) => ({ ...q, displayNumber: idx + 1 }));
        }
        return await cropCourseQuestions(term.hostCourse, term.termLabel);
    }

    // =========================================================================
    // 3. ÇOKLU DÖNEM AKILLI SET MOTORU (🔥 TEKRARLAR, 🔗 BENZERLER, 📘 ÖZGÜNLER)
    // =========================================================================

    function tokenizeForSimilarity(text) {
        return String(text || '')
            .toLocaleLowerCase('tr-TR')
            .replace(/[^a-zçğıöşü0-9\s]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 3 && !TR_STOPWORDS.has(w) && !/^\d+$/.test(w));
    }

    function computeJaccard(setA, setB) {
        if (!setA.size || !setB.size) return 0;
        let inter = 0;
        for (const w of setA) if (setB.has(w)) inter++;
        const union = setA.size + setB.size - inter;
        return union > 0 ? inter / union : 0;
    }

    function computeIdfCosine(vecA, vecB) {
        let dot = 0, normA = 0, normB = 0;
        for (const [k, v] of vecA.entries()) {
            normA += v * v;
            if (vecB.has(k)) dot += v * vecB.get(k);
        }
        for (const v of vecB.values()) normB += v * v;
        if (!normA || !normB) return 0;
        return dot / (Math.sqrt(normA) * Math.sqrt(normB));
    }

    function chunkList(list, size) {
        const out = [];
        for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
        return out;
    }

    async function ensureSmartSetsForSubject(subj, onProgress) {
        const cached = qState.smartSetCache.get(subj.key);
        if (cached && cached.termCount === subj.terms.length) {
            return cached.sets;
        }
        if (subj.terms.length < 2) return [];

        const allItems = [];
        for (let ti = 0; ti < subj.terms.length; ti++) {
            const term = subj.terms[ti];
            if (onProgress) {
                onProgress(`${subj.name} • ${term.termLabel} hazırlanıyor (${ti + 1}/${subj.terms.length})...`, Math.round(((ti + 0.5) / subj.terms.length) * 85));
            }
            const qs = await resolveTermQuestions(term);
            for (const q of qs) {
                const tokens = tokenizeForSimilarity(q.stemText || q.rawText);
                allItems.push({
                    termLabel: term.termLabel,
                    q,
                    tokens,
                    tokenSet: new Set(tokens)
                });
            }
        }

        if (onProgress) onProgress('Tekrar, benzer ve özgün sorular analiz ediliyor...', 94);

        // 1. Cluster exact/near-exact repeats (Jaccard >= 0.84)
        const visited = new Uint8Array(allItems.length);
        const clusters = [];
        for (let i = 0; i < allItems.length; i++) {
            if (visited[i]) continue;
            visited[i] = 1;
            const group = [allItems[i]];
            for (let j = i + 1; j < allItems.length; j++) {
                if (visited[j]) continue;
                const sim = computeJaccard(allItems[i].tokenSet, allItems[j].tokenSet);
                if (sim >= 0.84 && allItems[i].tokenSet.size >= 3) {
                    visited[j] = 1;
                    group.push(allItems[j]);
                }
            }
            clusters.push(group);
        }

        const repeatReps = [];
        const singletons = [];
        for (const group of clusters) {
            const rep = group.find(g => g.q.correctAnswer) || group[0];
            const sources = Array.from(new Set(group.map(g => g.termLabel).filter(Boolean)));
            const cloneQ = {
                ...rep.q,
                repeatCount: group.length,
                repeatSources: sources
            };
            if (group.length >= 2) repeatReps.push({ q: cloneQ, tokens: rep.tokens });
            else singletons.push({ q: cloneQ, tokens: rep.tokens });
        }
        repeatReps.sort((a, b) => b.q.repeatCount - a.q.repeatCount);

        // 2. IDF Cosine similarity for singletons
        const df = new Map();
        for (const it of singletons) {
            for (const w of new Set(it.tokens)) df.set(w, (df.get(w) || 0) + 1);
        }
        const N = Math.max(1, singletons.length);
        const vectors = singletons.map(it => {
            const vec = new Map();
            for (const w of it.tokens) {
                const idf = Math.log((N + 1) / ((df.get(w) || 0) + 1)) + 1;
                vec.set(w, (vec.get(w) || 0) + idf);
            }
            return vec;
        });

        const simPairs = Array.from({ length: singletons.length }, () => []);
        for (let i = 0; i < singletons.length; i++) {
            for (let j = i + 1; j < singletons.length; j++) {
                const sim = computeIdfCosine(vectors[i], vectors[j]);
                if (sim >= 0.32) {
                    simPairs[i].push({ idx: j, sim });
                    simPairs[j].push({ idx: i, sim });
                }
            }
        }

        const usedSim = new Uint8Array(singletons.length);
        const similarList = [];
        const uniqueList = [];

        for (let i = 0; i < singletons.length; i++) {
            if (usedSim[i]) continue;
            if (simPairs[i].length === 0) {
                uniqueList.push(singletons[i].q);
                continue;
            }
            let cur = i;
            while (cur !== -1 && !usedSim[cur]) {
                usedSim[cur] = 1;
                similarList.push(singletons[cur].q);
                const next = simPairs[cur].filter(p => !usedSim[p.idx]).sort((a, b) => b.sim - a.sim);
                cur = next.length ? next[0].idx : -1;
            }
        }

        const sets = [];
        // Chunk size 10 (AÖL standard exam = 10 questions!)
        if (repeatReps.length > 0) {
            const chunks = chunkList(repeatReps.map(r => r.q), 10);
            chunks.forEach((qs, idx) => {
                sets.push({
                    id: `smart_${subj.key}_rep_${idx + 1}`,
                    category: 'repeat',
                    shortTitle: chunks.length === 1 ? '🔥 Tekrarlar' : `🔥 Tekrarlar ${idx + 1}`,
                    questions: qs.map((q, qi) => ({ ...q, displayNumber: qi + 1 }))
                });
            });
        }
        if (similarList.length > 0) {
            const chunks = chunkList(similarList, 10);
            chunks.forEach((qs, idx) => {
                sets.push({
                    id: `smart_${subj.key}_sim_${idx + 1}`,
                    category: 'similar',
                    shortTitle: chunks.length === 1 ? '🔗 Benzerler' : `🔗 Benzerler ${idx + 1}`,
                    questions: qs.map((q, qi) => ({ ...q, displayNumber: qi + 1 }))
                });
            });
        }
        if (uniqueList.length > 0) {
            const chunks = chunkList(uniqueList, 10);
            chunks.forEach((qs, idx) => {
                sets.push({
                    id: `smart_${subj.key}_uniq_${idx + 1}`,
                    category: 'unique',
                    shortTitle: chunks.length === 1 ? '📘 Özgünler' : `📘 Özgünler ${idx + 1}`,
                    questions: qs.map((q, qi) => ({ ...q, displayNumber: qi + 1 }))
                });
            });
        }

        // Karma Deneme (10 random questions across all terms)
        if (allItems.length >= 10) {
            const pool = [...allItems.map(it => it.q)];
            for (let i = pool.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [pool[i], pool[j]] = [pool[j], pool[i]];
            }
            sets.push({
                id: `smart_${subj.key}_karma`,
                category: 'karma',
                shortTitle: '🎯 Karma Deneme (10 Soru)',
                questions: pool.slice(0, 10).map((q, qi) => ({ ...q, displayNumber: qi + 1 }))
            });
        }

        qState.smartSetCache.set(subj.key, { termCount: subj.terms.length, sets });
        return sets;
    }

    // =========================================================================
    // 4. AÖL DEĞERLENDİRME & KALICI İSTATİSTİK MOTORU (10 SORUDA 5 DOĞRU = GEÇTİ)
    // =========================================================================

    function evaluateAolAnswers(questions, answersMap) {
        let correct = 0;
        let wrong = 0;
        let blank = 0;
        let cancelled = 0;
        let unkeyed = 0;

        for (const q of questions) {
            const ans = answersMap[q.id] || null;
            if (q.correctAnswer === 'İPTAL') {
                // MEB kuralı: iptal edilen soru tüm adaylara doğru sayılır
                correct++;
                cancelled++;
            } else if (!q.correctAnswer) {
                // Cevap anahtarı olmayan soru haksız yere yanlış sayılmaz
                unkeyed++;
            } else if (!ans) {
                blank++;
            } else if (ans === q.correctAnswer) {
                correct++;
            } else {
                wrong++;
            }
        }

        const gradedTotal = Math.max(1, questions.length - unkeyed);
        // AÖL kuralı: Doğru yanlışı götürmez, her doğru eşit puan (100 / soru sayısı), 50+ = GEÇTİ
        const score = Math.round((correct / gradedTotal) * 100);
        const passed = score >= 50;

        return { correct, wrong, blank, cancelled, unkeyed, total: questions.length, gradedTotal, score, passed };
    }

    function loadStatsStore() {
        try {
            const raw = localStorage.getItem(STATS_STORAGE_KEY);
            if (!raw) return { courses: {}, updatedAt: null };
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.courses === 'object') return parsed;
        } catch (_) {}
        return { courses: {}, updatedAt: null };
    }

    function saveStatsStore(store) {
        try {
            store.updatedAt = new Date().toISOString();
            localStorage.setItem(STATS_STORAGE_KEY, JSON.stringify(store));
        } catch (_) {}
    }

    function recordQuizStat(statKey, courseName, evalRes, durationSec) {
        const store = loadStatsStore();
        if (!store.courses[statKey]) {
            store.courses[statKey] = {
                name: courseName,
                attempts: 0,
                passedAttempts: 0,
                totalScore: 0,
                bestScore: 0,
                lastScore: 0,
                lastDate: null,
                history: []
            };
        }
        const entry = store.courses[statKey];
        entry.name = courseName;
        entry.attempts++;
        if (evalRes.passed) entry.passedAttempts++;
        entry.totalScore += evalRes.score;
        entry.bestScore = Math.max(entry.bestScore, evalRes.score);
        entry.lastScore = evalRes.score;
        entry.lastDate = new Date().toISOString();
        entry.history.unshift({
            score: evalRes.score,
            correct: evalRes.correct,
            wrong: evalRes.wrong,
            blank: evalRes.blank,
            total: evalRes.total,
            passed: evalRes.passed,
            durationSec,
            date: entry.lastDate
        });
        if (entry.history.length > 20) entry.history = entry.history.slice(0, 20);
        saveStatsStore(store);
        updateStatsBadges();
    }

    function getGlobalStatsSummary() {
        const store = loadStatsStore();
        const entries = Object.values(store.courses || {});
        let totalAttempts = 0;
        let totalScoreSum = 0;
        let passedCourses = 0;
        for (const e of entries) {
            totalAttempts += e.attempts || 0;
            totalScoreSum += e.totalScore || 0;
            if ((e.lastScore || 0) >= 50) passedCourses++;
        }
        const avg = totalAttempts > 0 ? Math.round(totalScoreSum / totalAttempts) : 0;
        return {
            courseCount: entries.length,
            totalAttempts,
            avg,
            passedCourses
        };
    }

    function updateStatsBadges() {
        const sum = getGlobalStatsSummary();
        if (qEls.welcomeStatsStrip) {
            qEls.welcomeStatsStrip.classList.toggle('hidden', sum.totalAttempts === 0);
            if (qEls.welcomeStatsAvg) qEls.welcomeStatsAvg.textContent = `${sum.avg} Puan`;
            if (qEls.welcomeStatsMeta) qEls.welcomeStatsMeta.textContent = `(${sum.courseCount} Ders • ${sum.totalAttempts} Deneme)`;
        }
        if (qEls.sidebarStatsCount) {
            qEls.sidebarStatsCount.textContent = sum.totalAttempts > 0 ? `${sum.avg} Ort.` : '';
        }
    }

    // =========================================================================
    // 5. GÖRÜNÜM YÖNETİMİ & KENAR ÇUBUĞU
    // =========================================================================

    function setQuizView(viewName) {
        qState.activeView = viewName;
        const catalog = buildUnifiedCatalog();
        const hasAnyData = catalog.length > 0;
        const showStudio = hasAnyData || viewName === 'loading';

        qEls.viewWelcome?.classList.toggle('hidden', showStudio);
        qEls.studioShell?.classList.toggle('hidden', !showStudio);

        if (!showStudio) {
            updateStatsBadges();
            return;
        }

        qEls.viewHub?.classList.toggle('hidden', viewName !== 'hub');
        qEls.viewLoading?.classList.toggle('hidden', viewName !== 'loading');
        qEls.viewPlay?.classList.toggle('hidden', viewName !== 'play');
        qEls.viewResults?.classList.toggle('hidden', viewName !== 'results');
    }

    function showCroppingLoader(title, status, pct = 20) {
        setQuizView('loading');
        if (qEls.loadingTitle) qEls.loadingTitle.textContent = title || 'Sorular Hazırlanıyor...';
        if (qEls.loadingStatus) qEls.loadingStatus.textContent = status || 'Yüksek çözünürlüklü sorular kesiliyor...';
        if (qEls.loadingBar) qEls.loadingBar.style.width = `${Math.max(8, Math.min(100, pct))}%`;
    }

    function renderSidebar() {
        const catalog = buildUnifiedCatalog();
        const hasAnyData = catalog.length > 0;

        if (!hasAnyData) {
            setQuizView('hub');
            return;
        }

        const selectedSubjects = catalog.filter(s => s.isSelected);
        const multiSubjects = catalog.filter(s => s.terms.length >= 2);

        if (qEls.filterCountAll) qEls.filterCountAll.textContent = catalog.length;
        if (qEls.filterCountSelected) qEls.filterCountSelected.textContent = selectedSubjects.length;
        if (qEls.filterCountMulti) qEls.filterCountMulti.textContent = multiSubjects.length;

        // Multi-course exam launch bar
        if (qEls.multiExamCard) {
            qEls.multiExamCard.classList.toggle('hidden', selectedSubjects.length < 2);
            if (qEls.multiExamSub) {
                const totalQ = selectedSubjects.reduce((s, subj) => s + (subj.terms[0]?.questionCount || 10), 0);
                qEls.multiExamSub.textContent = `${selectedSubjects.length} seçili ders • ~${totalQ} soru`;
            }
        }

        // Update filter tab button styles
        const tabBtns = [
            { el: qEls.filterBtnAll, key: 'all' },
            { el: qEls.filterBtnSelected, key: 'selected' },
            { el: qEls.filterBtnMulti, key: 'multi' }
        ];
        for (const tb of tabBtns) {
            if (!tb.el) continue;
            const active = qState.sidebarFilter === tb.key;
            tb.el.className = active
                ? 'flex-1 py-1.5 px-2 rounded-lg bg-white text-indigo-700 shadow-2xs font-bold flex items-center justify-center gap-1 transition text-[11px]'
                : 'flex-1 py-1.5 px-2 rounded-lg text-slate-600 hover:text-slate-900 font-medium flex items-center justify-center gap-1 transition text-[11px]';
        }

        // Filter catalog
        const q = qState.sidebarSearch.trim().toLocaleLowerCase('tr-TR');
        let filtered = catalog;
        if (qState.sidebarFilter === 'selected') {
            filtered = selectedSubjects;
        } else if (qState.sidebarFilter === 'multi') {
            filtered = multiSubjects;
        }
        if (q) {
            filtered = filtered.filter(s =>
                s.fullTitle.toLocaleLowerCase('tr-TR').includes(q) ||
                s.code.toLowerCase().includes(q)
            );
        }

        if (!qEls.sidebarList) return;
        if (filtered.length === 0) {
            qEls.sidebarList.innerHTML = `
                <div class="text-center py-8 px-3 text-xs text-slate-400">
                    ${qState.sidebarFilter === 'selected'
                        ? 'Henüz seçili dersiniz yok.<br><strong>Tümü</strong> sekmesinden derslerin yanındaki yıldıza (★) basarak derslerinizi seçebilirsiniz.'
                        : (qState.sidebarFilter === 'multi'
                            ? 'Çok dönemli ders yok.<br>Aynı dersin 2+ farklı dönem PDF\'ini yüklediğinizde burada gruplanır.'
                            : 'Aramanızla eşleşen ders bulunamadı.')}
                </div>`;
            return;
        }

        const statsStore = loadStatsStore();
        const activeExamKey = qState.activeQuiz?.examKey || '';

        const html = filtered.map(subj => {
            const isExpanded = qState.expandedFolders.has(subj.key) || (filtered.length <= 4 && subj.terms.length === 1);
            const stat = statsStore.courses[subj.key];
            const statusDot = stat
                ? (stat.lastScore >= 50
                    ? `<span class="w-2 h-2 rounded-full bg-emerald-500 shrink-0" title="Son sınav: ${stat.lastScore} puan (Geçti)"></span>`
                    : `<span class="w-2 h-2 rounded-full bg-rose-500 shrink-0" title="Son sınav: ${stat.lastScore} puan (Kaldı)"></span>`)
                : `<span class="w-2 h-2 rounded-full bg-slate-300 shrink-0"></span>`;

            const multiBadge = subj.terms.length >= 2
                ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 shrink-0">${subj.terms.length} Dönem</span>`
                : '';

            let innerHtml = '';
            if (isExpanded) {
                const termBtns = subj.terms.map(t => {
                    const exKey = `term::${t.id}`;
                    const isActive = activeExamKey === exKey;
                    const saved = qState.examStates.get(exKey);
                    let pillHtml = `<span class="text-[10px] text-slate-400 font-medium">${t.questionCount} soru</span>`;
                    if (saved && saved.completed && saved.snapshot) {
                        const sc = saved.snapshot.evalRes.score;
                        const passCls = sc >= 50 ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700';
                        pillHtml = `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full ${passCls}">${sc}p</span>`;
                    } else if (saved && Object.keys(saved.answers || {}).length > 0) {
                        const ansCount = Object.keys(saved.answers).length;
                        pillHtml = `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">${ansCount}/${t.questionCount}</span>`;
                    }

                    const currBadge = t.curriculumWarn
                        ? `<span class="text-[9px] font-bold px-1 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200 shrink-0" title="${escapeHtml(t.curriculumWarn.tip)}">${escapeHtml(t.curriculumWarn.short)}</span>`
                        : '';

                    return `
                        <button type="button" data-quiz-open-term="${escapeHtml(t.id)}" data-quiz-subj="${escapeHtml(subj.key)}"
                                class="w-full text-left px-2.5 py-1.5 rounded-lg text-[11.5px] flex items-center justify-between gap-1.5 transition ${isActive ? 'bg-indigo-600 text-white font-bold shadow-xs' : 'hover:bg-indigo-50 text-slate-700 font-medium'}">
                            <span class="truncate">${escapeHtml(t.termLabel)}</span>
                            <span class="flex items-center gap-1 shrink-0 ${isActive ? 'text-indigo-100' : ''}">${currBadge}${pillHtml}</span>
                        </button>`;
                }).join('');

                // Smart Sets section for 2+ terms
                let smartHtml = '';
                if (subj.terms.length >= 2) {
                    const cachedSmart = qState.smartSetCache.get(subj.key);
                    if (cachedSmart && cachedSmart.termCount === subj.terms.length && cachedSmart.sets.length > 0) {
                        smartHtml = `
                            <div class="pt-1.5 mt-1.5 border-t border-slate-100 space-y-1">
                                <div class="px-2 text-[10px] font-bold uppercase tracking-wider text-indigo-500">Akıllı Setler</div>
                                ${cachedSmart.sets.map(ss => {
                                    const sKey = `smart::${ss.id}`;
                                    const isActive = activeExamKey === sKey;
                                    return `
                                        <button type="button" data-quiz-open-smart="${escapeHtml(ss.id)}" data-quiz-subj="${escapeHtml(subj.key)}"
                                                class="w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] flex items-center justify-between gap-2 transition ${isActive ? 'bg-indigo-600 text-white font-bold' : 'bg-slate-50 hover:bg-indigo-50 text-slate-700 font-semibold'}">
                                            <span class="truncate">${escapeHtml(ss.shortTitle)}</span>
                                            <span class="text-[10px] shrink-0 ${isActive ? 'text-indigo-100' : 'text-slate-400'}">${ss.questions.length}s</span>
                                        </button>`;
                                }).join('')}
                            </div>`;
                    } else {
                        smartHtml = `
                            <div class="pt-1.5 mt-1.5 border-t border-slate-100">
                                <button type="button" data-quiz-build-smart="${escapeHtml(subj.key)}"
                                        class="w-full px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 flex items-center justify-center gap-1.5 transition">
                                    <span>🔥 Tekrar / Benzer / Karma Set Oluştur</span>
                                </button>
                            </div>`;
                    }
                }

                innerHtml = `<div class="px-2 pb-2 pt-1 space-y-1 border-t border-slate-100 bg-white">${termBtns}${smartHtml}</div>`;
            }

            return `
                <div class="rounded-xl border ${subj.isSelected ? 'border-indigo-200 bg-indigo-50/30' : 'border-slate-200 bg-white'} overflow-hidden transition">
                    <div class="flex items-center gap-1.5 px-2.5 py-2">
                        <button type="button" data-quiz-star="${escapeHtml(subj.key)}" title="${subj.isSelected ? 'Seçili derslerimden çıkar' : 'Seçili derslerime ekle'}"
                                class="w-6 h-6 rounded-lg flex items-center justify-center shrink-0 transition ${subj.isSelected ? 'bg-amber-100 text-amber-500' : 'text-slate-300 hover:text-amber-400 hover:bg-slate-100'}">
                            <span class="text-sm leading-none">${subj.isSelected ? '★' : '☆'}</span>
                        </button>
                        <button type="button" data-quiz-folder="${escapeHtml(subj.key)}" class="flex-1 min-w-0 text-left flex items-center justify-between gap-1.5">
                            <div class="min-w-0 flex items-center gap-1.5">
                                ${statusDot}
                                <span class="text-xs font-bold text-slate-800 truncate">${escapeHtml(subj.fullTitle)}</span>
                            </div>
                            <div class="flex items-center gap-1 shrink-0">
                                ${multiBadge}
                                <span class="text-[11px] text-slate-400">${isExpanded ? '▾' : '▸'}</span>
                            </div>
                        </button>
                    </div>
                    ${innerHtml}
                </div>`;
        }).join('');

        qEls.sidebarList.innerHTML = html;
        updateStatsBadges();
    }

    function renderHubView() {
        const catalog = buildUnifiedCatalog();
        if (catalog.length === 0) {
            setQuizView('hub');
            return;
        }
        setQuizView('hub');

        const selectedSubjects = catalog.filter(s => s.isSelected);
        const uniqueTerms = new Set();
        for (const s of catalog) for (const t of s.terms) uniqueTerms.add(t.termLabel);

        if (qEls.hubSummaryMeta) {
            qEls.hubSummaryMeta.textContent = `${catalog.length} benzersiz ders • ${uniqueTerms.size} sınav dönemi • ${selectedSubjects.length} seçili ders`;
        }

        if (qEls.hubMultiBtnWrap) {
            const hasMultiTermSelected = selectedSubjects.some(s => s.terms.length >= 2);
            qEls.hubMultiBtnWrap.classList.toggle('hidden', selectedSubjects.length < 1 || (selectedSubjects.length < 2 && !hasMultiTermSelected));
            if (qEls.hubMultiBtn) {
                qEls.hubMultiBtn.classList.toggle('hidden', selectedSubjects.length < 2);
            }
            if (qEls.hubMultiBtnLabel) {
                qEls.hubMultiBtnLabel.textContent = `Seçili ${selectedSubjects.length} Dersle Toplu Deneme`;
            }
            if (qEls.hubKarmaBtn) {
                qEls.hubKarmaBtn.classList.toggle('hidden', !hasMultiTermSelected);
                if (qEls.hubKarmaBtnLabel) {
                    qEls.hubKarmaBtnLabel.textContent = `📚 Karma Deneme (${selectedSubjects.length} Ders • Tüm Dönemler)`;
                }
            }
        }

        // Sadece kullanıcının yıldızladığı (★) seçili dersleri göster; seçim yoksa temiz rehber kartı göster
        const displayList = selectedSubjects;
        if (qEls.hubCardsTitle) {
            qEls.hubCardsTitle.textContent = selectedSubjects.length > 0
                ? `Seçili Derslerim (${selectedSubjects.length})`
                : 'Seçili Derslerim';
        }

        const statsStore = loadStatsStore();
        if (qEls.hubCourseGrid) {
            if (displayList.length === 0) {
                qEls.hubCourseGrid.innerHTML = `
                    <div class="col-span-full bg-white rounded-2xl border-2 border-dashed border-slate-200 p-7 sm:p-9 text-center space-y-3">
                        <div class="w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 text-amber-500 flex items-center justify-center mx-auto text-2xl font-bold">★</div>
                        <h4 class="text-sm sm:text-base font-extrabold text-slate-800">Henüz Çalışma Dersi Seçmediniz</h4>
                        <p class="text-xs sm:text-sm text-slate-500 max-w-md mx-auto leading-relaxed">
                            Sol listeden bu dönem girdiğiniz derslerin yanındaki <strong class="text-amber-600">★ (yıldız)</strong> işaretine dokunun. Seçtiğiniz dersler burada kart olarak toplanır, <strong>Toplu Deneme</strong> ve <strong>Karma Deneme</strong> açılır.
                        </p>
                        <p class="text-[11px] text-slate-400">
                            İsterseniz yıldızlamadan da sol listeden herhangi bir derse tıklayıp dönem seçerek hemen sınava başlayabilirsiniz.
                        </p>
                    </div>`;
                refreshIcons();
                return;
            }
            qEls.hubCourseGrid.innerHTML = displayList.map(subj => {
                const newest = subj.terms[0];
                const stat = statsStore.courses[subj.key];
                const badgeHtml = stat
                    ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${stat.lastScore >= 50 ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}">Son: ${stat.lastScore} Puan (${stat.lastScore >= 50 ? 'Geçti' : 'Kaldı'})</span>`
                    : `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">${newest?.questionCount || 10} Soru</span>`;

                return `
                    <div class="bg-white rounded-2xl border border-slate-200 hover:border-indigo-300 hover:shadow-md p-4 flex flex-col justify-between gap-3 transition group">
                        <div>
                            <div class="flex items-start justify-between gap-2 mb-1.5">
                                <span class="text-[10.5px] font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-lg">${escapeHtml(newest.termLabel)}</span>
                                ${badgeHtml}
                            </div>
                            <h4 class="font-bold text-sm text-slate-900 leading-snug">${escapeHtml(subj.name)}</h4>
                            <p class="text-[11px] text-slate-500 mt-1">
                                ${subj.terms.length > 1 ? `${subj.terms.length} farklı dönem yüklü` : `${newest?.questionCount || 10} soru hazır`}
                            </p>
                        </div>
                        <div class="flex items-center gap-1.5">
                            <button type="button" data-quiz-open-term="${escapeHtml(newest.id)}" data-quiz-subj="${escapeHtml(subj.key)}"
                                    class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs py-2 px-3 rounded-xl transition flex items-center justify-center gap-1.5">
                                <span>Sınava Başla</span>
                                <span>→</span>
                            </button>
                            ${subj.terms.length >= 2 ? `
                                <button type="button" data-quiz-build-smart="${escapeHtml(subj.key)}" title="Tekrar, Benzer ve Karma setleri oluştur"
                                        class="py-2 px-2.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 text-xs font-bold transition">
                                    🔥
                                </button>` : ''}
                        </div>
                    </div>`;
            }).join('');
        }
        refreshIcons();
    }

    // =========================================================================
    // 6. SINAV OTURUMU BAŞLATMA (TEKLİ DERS / AKILLI SET / TOPLU DENEME)
    // =========================================================================

    function stopTimer() {
        if (qState.timerInterval) {
            clearInterval(qState.timerInterval);
            qState.timerInterval = null;
        }
    }

    function clearAutoAdvance() {
        if (qState.autoAdvanceTimer) {
            clearTimeout(qState.autoAdvanceTimer);
            qState.autoAdvanceTimer = null;
        }
    }

    function updateTimerUI() {
        const aq = qState.activeQuiz;
        if (!aq || !qEls.timerText) return;
        if (aq.useCountdown) {
            const rem = Math.max(0, aq.countdownSeconds - aq.elapsedSeconds);
            qEls.timerText.textContent = formatTime(rem);
            if (qEls.timerPill) {
                qEls.timerPill.classList.toggle('bg-rose-100', rem <= 60);
                qEls.timerPill.classList.toggle('text-rose-700', rem <= 60);
                qEls.timerPill.classList.toggle('border-rose-300', rem <= 60);
            }
            if (rem === 0 && !aq.completed) {
                showToast('Süre doldu! Sınavınız otomatik değerlendiriliyor.', 'warning');
                finishActiveQuiz();
            }
        } else {
            qEls.timerText.textContent = formatTime(aq.elapsedSeconds);
            if (qEls.timerPill) {
                qEls.timerPill.classList.remove('bg-rose-100', 'text-rose-700', 'border-rose-300');
            }
        }
    }

    function startTimer() {
        stopTimer();
        updateTimerUI();
        qState.timerInterval = setInterval(() => {
            if (!qState.activeQuiz || qState.activeQuiz.completed) {
                stopTimer();
                return;
            }
            qState.activeQuiz.elapsedSeconds++;
            updateTimerUI();
        }, 1000);
    }

    function persistCurrentQuizState() {
        const aq = qState.activeQuiz;
        if (!aq || aq.isRetrySubset) return;
        qState.examStates.set(aq.examKey, {
            answers: { ...aq.answers },
            currentIdx: aq.currentIdx,
            mode: aq.mode,
            autoAdvance: aq.autoAdvance,
            elapsedSeconds: aq.elapsedSeconds,
            completed: aq.completed,
            snapshot: aq.snapshot || null
        });
        scheduleQuizStateSave();
    }

    function launchQuizSession(cfg) {
        stopTimer();
        clearAutoAdvance();

        const saved = (!cfg.forceFresh && !cfg.isRetrySubset) ? qState.examStates.get(cfg.examKey) : null;
        const defaultCountdownMin = cfg.isMultiCourse ? 100 : 15;

        qState.activeQuiz = {
            examKey: cfg.examKey,
            title: cfg.title,
            subtitle: cfg.subtitle || '',
            statKey: cfg.statKey,
            subjectKey: cfg.subjectKey || null,
            isMultiCourse: !!cfg.isMultiCourse,
            isRetrySubset: !!cfg.isRetrySubset,
            isSmartSet: !!cfg.isSmartSet,
            questions: cfg.questions,
            answers: saved ? { ...saved.answers } : {},
            currentIdx: saved ? Math.min(saved.currentIdx || 0, Math.max(0, cfg.questions.length - 1)) : 0,
            mode: saved?.mode || (cfg.isMultiCourse ? 'exam' : 'instant'),
            autoAdvance: saved?.autoAdvance !== undefined ? saved.autoAdvance : !cfg.isMultiCourse,
            elapsedSeconds: saved?.elapsedSeconds || 0,
            countdownSeconds: defaultCountdownMin * 60,
            useCountdown: false,
            completed: !!saved?.completed,
            snapshot: saved?.snapshot || null,
            darkCard: qState.activeQuiz?.darkCard || false
        };

        if (qEls.countdownBtn) {
            qEls.countdownBtn.textContent = `${defaultCountdownMin} dk`;
            qEls.countdownBtn.classList.remove('bg-indigo-600', 'text-white', 'border-indigo-600');
            qEls.countdownBtn.classList.add('bg-white', 'text-slate-600', 'border-slate-200');
        }

        renderSidebar();

        if (qState.activeQuiz.completed && qState.activeQuiz.snapshot) {
            renderResultsView();
        } else {
            setQuizView('play');
            syncPlayHeaderUI();
            renderCurrentQuestion();
            startTimer();
        }

        // On mobile, scroll quiz stage into view smoothly
        if (window.innerWidth < 768) {
            qEls.studioMain?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    async function openTermExam(subjectKey, termId, forceFresh = false) {
        const catalog = buildUnifiedCatalog();
        const subj = catalog.find(s => s.key === subjectKey);
        if (!subj) return;
        const term = subj.terms.find(t => t.id === termId);
        if (!term) return;

        qState.expandedFolders.add(subj.key);
        showCroppingLoader(`${subj.fullTitle}`, `${term.termLabel} soruları yüksek netlikte kesiliyor...`, 45);

        try {
            const questions = await resolveTermQuestions(term);
            if (!questions || questions.length === 0) {
                showToast('Bu derste kesilebilecek soru tespit edilemedi.', 'warning');
                renderHubView();
                return;
            }
            launchQuizSession({
                examKey: `term::${term.id}`,
                title: `${subj.fullTitle}`,
                subtitle: term.termLabel,
                statKey: subj.key,
                subjectKey: subj.key,
                questions,
                forceFresh
            });
            const bridge = getBridge();
            bridge?.trackEvent?.('aol_online_sinav_basladi', { ders_kodu: subj.code, soru_sayisi: questions.length });
        } catch (err) {
            console.error(err);
            showToast('Sorular kesilirken hata oluştu: ' + err.message, 'error');
            renderHubView();
        }
    }

    async function openSmartSetExam(subjectKey, smartSetId, forceFresh = false) {
        const catalog = buildUnifiedCatalog();
        const subj = catalog.find(s => s.key === subjectKey);
        if (!subj) return;
        const cached = qState.smartSetCache.get(subj.key);
        const ss = cached?.sets?.find(s => s.id === smartSetId);
        if (!ss || !ss.questions.length) return;

        launchQuizSession({
            examKey: `smart::${ss.id}`,
            title: `${subj.fullTitle} — ${ss.shortTitle}`,
            subtitle: `${subj.terms.length} Dönem Akıllı Seti`,
            statKey: subj.key,
            subjectKey: subj.key,
            isSmartSet: true,
            questions: ss.questions,
            forceFresh
        });
    }

    async function buildAndShowSmartSets(subjectKey) {
        const catalog = buildUnifiedCatalog();
        const subj = catalog.find(s => s.key === subjectKey);
        if (!subj || subj.terms.length < 2) return;

        qState.expandedFolders.add(subj.key);
        showCroppingLoader(`${subj.name} — Akıllı Analiz`, 'Çoklu dönem soruları kesiliyor ve karşılaştırılıyor...', 15);
        try {
            const sets = await ensureSmartSetsForSubject(subj, (msg, pct) => {
                showCroppingLoader(`${subj.name} — Akıllı Analiz`, msg, pct);
            });
            renderSidebar();
            if (sets.length > 0) {
                showToast(`${subj.name}: ${sets.length} akıllı set oluşturuldu!`, 'success');
                openSmartSetExam(subj.key, sets[0].id, true);
            } else {
                renderHubView();
            }
        } catch (err) {
            console.error(err);
            showToast('Akıllı set oluşturulurken hata: ' + err.message, 'error');
            renderHubView();
        }
    }

    async function launchMultiCourseExam() {
        const catalog = buildUnifiedCatalog();
        const selected = catalog.filter(s => s.isSelected);
        if (selected.length === 0) {
            showToast('Toplu deneme için önce en az 1 ders seçin (★).', 'warning');
            return;
        }

        const combinedQuestions = [];
        let globalNum = 1;

        for (let i = 0; i < selected.length; i++) {
            const subj = selected[i];
            const term = subj.terms[0]; // En güncel dönem
            showCroppingLoader(
                `Toplu Deneme Hazırlanıyor (${i + 1}/${selected.length})`,
                `${subj.fullTitle} (${term.termLabel}) kesiliyor...`,
                Math.round(((i + 0.5) / selected.length) * 100)
            );
            const qs = await resolveTermQuestions(term);
            for (const q of qs) {
                combinedQuestions.push({
                    ...q,
                    id: `multi_${subj.key}_${q.id}`,
                    displayNumber: globalNum++,
                    courseKey: subj.key,
                    courseLabel: subj.fullTitle
                });
            }
        }

        if (combinedQuestions.length === 0) {
            showToast('Seçili derslerden soru kesilemedi.', 'warning');
            renderHubView();
            return;
        }

        launchQuizSession({
            examKey: `multi::${selected.map(s => s.code).join('_')}`,
            title: `Toplu AÖL Deneme Sınavı (${selected.length} Ders)`,
            subtitle: `${combinedQuestions.length} Soru • Her Ders 50+ Puan Geçme Barajı`,
            statKey: 'multi_deneme',
            isMultiCourse: true,
            questions: combinedQuestions,
            forceFresh: true
        });
        showToast(`${selected.length} ders (${combinedQuestions.length} soru) hazır — Başarılar!`, 'success');
    }

    async function launchMultiCourseKarmaExam() {
        const catalog = buildUnifiedCatalog();
        const selected = catalog.filter(s => s.isSelected);
        if (selected.length === 0) {
            showToast('Karma deneme için önce en az 1 ders seçin (★).', 'warning');
            return;
        }

        const combinedQuestions = [];
        let globalNum = 1;
        let totalPoolSize = 0;
        let maxTermsUsed = 0;

        for (let i = 0; i < selected.length; i++) {
            const subj = selected[i];
            const currentTerms = subj.terms.filter(t => !t.curriculumWarn);
            const termsToUse = currentTerms.length > 0 ? currentTerms : subj.terms;
            if (termsToUse.length > maxTermsUsed) maxTermsUsed = termsToUse.length;
            const pool = [];

            for (let ti = 0; ti < termsToUse.length; ti++) {
                const term = termsToUse[ti];
                const pct = Math.round(((i + (ti + 0.5) / Math.max(1, termsToUse.length)) / selected.length) * 100);
                showCroppingLoader(
                    `Karma Deneme Hazırlanıyor (${i + 1}/${selected.length})`,
                    `${subj.fullTitle} • ${term.termLabel} (${ti + 1}/${termsToUse.length}) kesiliyor...`,
                    pct
                );
                const qs = await resolveTermQuestions(term);
                for (const q of qs) pool.push(q);
            }

            totalPoolSize += pool.length;
            // Fisher-Yates karıştırma (2, 3, 4, 5+ dönem fark etmeksizin tüm havuzdan rastgele 10 soru)
            for (let k = pool.length - 1; k > 0; k--) {
                const j = Math.floor(Math.random() * (k + 1));
                [pool[k], pool[j]] = [pool[j], pool[k]];
            }
            const picked = pool.slice(0, Math.min(10, pool.length));
            for (const q of picked) {
                combinedQuestions.push({
                    ...q,
                    id: `karma_${subj.key}_${Date.now()}_${globalNum}`,
                    displayNumber: globalNum++,
                    courseKey: subj.key,
                    courseLabel: subj.fullTitle
                });
            }
        }

        if (combinedQuestions.length === 0) {
            showToast('Seçili derslerden karma soru kesilemedi.', 'warning');
            renderHubView();
            return;
        }

        launchQuizSession({
            examKey: `karma_multi::${selected.map(s => s.code).join('_')}::${Date.now()}`,
            title: `📚 Karma AÖL Deneme (${selected.length} Ders)`,
            subtitle: `${combinedQuestions.length} Rastgele Soru (${totalPoolSize} soruluk havuzdan) • 50+ Puan Geçer`,
            statKey: 'multi_karma_deneme',
            isMultiCourse: selected.length > 1,
            isSmartSet: true,
            questions: combinedQuestions,
            forceFresh: true
        });
        showToast(`${selected.length} dersten ${totalPoolSize} soruluk havuzdan ${combinedQuestions.length} rastgele soru seçildi — Başarılar!`, 'success');
    }

    // =========================================================================
    // 7. ETKİLEŞİMLİ SORU EKRANI & KLAVYE KISAYOLLARI
    // =========================================================================

    function syncPlayHeaderUI() {
        const aq = qState.activeQuiz;
        if (!aq) return;

        if (qEls.playTitle) qEls.playTitle.textContent = aq.title;
        if (qEls.playSubtitle) qEls.playSubtitle.textContent = aq.subtitle || '';
        if (qEls.playRetryBadge) qEls.playRetryBadge.classList.toggle('hidden', !aq.isRetrySubset);

        // Mode buttons
        const isInstant = aq.mode === 'instant';
        if (qEls.btnModeInstant) {
            qEls.btnModeInstant.className = isInstant
                ? 'px-2.5 py-1 rounded-lg bg-white text-indigo-700 font-bold shadow-2xs transition text-[11px]'
                : 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 font-medium transition text-[11px]';
        }
        if (qEls.btnModeExam) {
            qEls.btnModeExam.className = !isInstant
                ? 'px-2.5 py-1 rounded-lg bg-white text-indigo-700 font-bold shadow-2xs transition text-[11px]'
                : 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 font-medium transition text-[11px]';
        }

        // Auto-advance button
        if (qEls.btnAutoAdvance) {
            qEls.btnAutoAdvance.className = aq.autoAdvance
                ? 'px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-[11px] flex items-center gap-1.5 transition'
                : 'px-2.5 py-1 rounded-lg bg-slate-100 text-slate-500 border border-slate-200 font-medium text-[11px] flex items-center gap-1.5 transition';
            if (qEls.autoAdvanceDot) {
                qEls.autoAdvanceDot.className = aq.autoAdvance ? 'w-2 h-2 rounded-full bg-emerald-500' : 'w-2 h-2 rounded-full bg-slate-400';
            }
        }

        // Dark question card toggle
        if (qEls.questionImageBox) {
            qEls.questionImageBox.classList.toggle('quiz-dark-invert', !!aq.darkCard);
        }
        if (qEls.btnDarkCard) {
            qEls.btnDarkCard.className = aq.darkCard
                ? 'px-2.5 py-1 rounded-lg bg-slate-800 text-amber-300 border border-slate-700 font-bold text-[11px] transition'
                : 'px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 font-semibold text-[11px] transition';
        }
    }

    function renderCurrentQuestion() {
        const aq = qState.activeQuiz;
        if (!aq || !aq.questions.length) return;

        const q = aq.questions[aq.currentIdx];
        const total = aq.questions.length;
        const answeredCount = Object.keys(aq.answers).length;
        const pct = Math.round((answeredCount / total) * 100);

        if (qEls.progressLabel) qEls.progressLabel.textContent = `Soru ${aq.currentIdx + 1} / ${total}`;
        if (qEls.progressBar) qEls.progressBar.style.width = `${pct}%`;
        if (qEls.progressPct) qEls.progressPct.textContent = `%${pct}`;

        // Course pill (especially helpful in Multi-Course Exam)
        if (qEls.questionCoursePill) {
            if (aq.isMultiCourse && q.courseLabel) {
                qEls.questionCoursePill.textContent = `${q.courseLabel} • Soru ${q.number}`;
                qEls.questionCoursePill.classList.remove('hidden');
            } else if (q.termLabel && aq.isSmartSet) {
                qEls.questionCoursePill.textContent = `${q.termLabel} • Soru ${q.number}`;
                qEls.questionCoursePill.classList.remove('hidden');
            } else {
                qEls.questionCoursePill.classList.add('hidden');
            }
        }

        // Repeat badge (Smart Sets)
        if (qEls.repeatBadge) {
            if (q.repeatCount && q.repeatCount >= 2) {
                const srcs = (q.repeatSources || []).slice(0, 3).join(', ');
                qEls.repeatBadge.textContent = `🔥 ${q.repeatCount}x Çıkmış${srcs ? ` (${srcs})` : ''}`;
                qEls.repeatBadge.classList.remove('hidden');
            } else {
                qEls.repeatBadge.classList.add('hidden');
            }
        }

        // Optional shared passage image above question
        if (qEls.passageWrap && qEls.passageImg) {
            if (q.passageDataUrl) {
                qEls.passageImg.src = q.passageDataUrl;
                qEls.passageWrap.classList.remove('hidden');
            } else {
                qEls.passageWrap.classList.add('hidden');
            }
        }

        // Main cropped question image
        if (qEls.questionImg) {
            qEls.questionImg.src = q.imageDataUrl;
            qEls.questionImg.alt = `Soru ${aq.currentIdx + 1}`;
        }

        // Cancelled question banner
        if (qEls.cancelledBanner) {
            qEls.cancelledBanner.classList.toggle('hidden', q.correctAnswer !== 'İPTAL');
        }

        // 4 Option Buttons (A, B, C, D)
        const userAns = aq.answers[q.id] || null;
        const showFeedback = aq.mode === 'instant' && !!userAns;

        if (qEls.optionsGrid) {
            qEls.optionsGrid.innerHTML = QUIZ_OPTIONS.map((letter, idx) => {
                let cls = 'bg-white hover:bg-indigo-50/70 border-slate-200 hover:border-indigo-400 text-slate-800';
                let badge = `<span class="w-8 h-8 rounded-lg bg-slate-100 text-slate-700 font-extrabold text-sm flex items-center justify-center shrink-0">${letter}</span>`;
                let statusIcon = `<span class="text-[10px] text-slate-400 font-medium">${idx + 1}</span>`;

                if (showFeedback) {
                    if (q.correctAnswer === letter) {
                        cls = 'bg-emerald-50 border-emerald-500 text-emerald-900 ring-2 ring-emerald-500/25';
                        badge = `<span class="w-8 h-8 rounded-lg bg-emerald-600 text-white font-extrabold text-sm flex items-center justify-center shrink-0">${letter}</span>`;
                        statusIcon = `<span class="text-xs font-extrabold text-emerald-700">✓ Doğru</span>`;
                    } else if (userAns === letter && q.correctAnswer && q.correctAnswer !== 'İPTAL') {
                        cls = 'bg-rose-50 border-rose-500 text-rose-900 ring-2 ring-rose-500/25';
                        badge = `<span class="w-8 h-8 rounded-lg bg-rose-600 text-white font-extrabold text-sm flex items-center justify-center shrink-0">${letter}</span>`;
                        statusIcon = `<span class="text-xs font-extrabold text-rose-700">✗ Yanlış</span>`;
                    } else if (userAns === letter && !q.correctAnswer) {
                        cls = 'bg-indigo-50 border-indigo-500 text-indigo-900 ring-2 ring-indigo-500/25';
                        badge = `<span class="w-8 h-8 rounded-lg bg-indigo-600 text-white font-extrabold text-sm flex items-center justify-center shrink-0">${letter}</span>`;
                        statusIcon = `<span class="text-[11px] font-bold text-indigo-700">İşaretli</span>`;
                    } else {
                        cls = 'bg-slate-50/60 border-slate-200 text-slate-400 opacity-75';
                    }
                } else if (userAns === letter) {
                    cls = 'bg-indigo-50 border-indigo-600 text-indigo-900 ring-2 ring-indigo-500/25';
                    badge = `<span class="w-8 h-8 rounded-lg bg-indigo-600 text-white font-extrabold text-sm flex items-center justify-center shrink-0">${letter}</span>`;
                    statusIcon = `<span class="text-xs font-extrabold text-indigo-700">Seçili ✓</span>`;
                }

                return `
                    <button type="button" data-quiz-opt="${letter}"
                            class="quiz-opt-btn border-2 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2 transition cursor-pointer ${cls}">
                        <div class="flex items-center gap-2.5">
                            ${badge}
                            <span class="font-bold text-sm">${letter} Şıkkı</span>
                        </div>
                        ${statusIcon}
                    </button>`;
            }).join('');
        }

        // Prev / Next / Finish nav buttons
        if (qEls.btnPrev) qEls.btnPrev.disabled = aq.currentIdx === 0;
        const isLast = aq.currentIdx === total - 1;
        if (qEls.btnNext) qEls.btnNext.classList.toggle('hidden', isLast);
        if (qEls.btnFinishBottom) qEls.btnFinishBottom.classList.toggle('hidden', !isLast);

        renderQuestionMap();
    }

    function renderQuestionMap() {
        const aq = qState.activeQuiz;
        if (!aq || !qEls.mapGrid) return;

        const buildBtn = (q, idx) => {
            const ans = aq.answers[q.id];
            const isCurrent = idx === aq.currentIdx;
            let cls = 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100';

            if (ans) {
                if (aq.mode === 'instant' && q.correctAnswer && q.correctAnswer !== 'İPTAL') {
                    cls = ans === q.correctAnswer
                        ? 'bg-emerald-500 text-white border-emerald-600'
                        : 'bg-rose-500 text-white border-rose-600';
                } else {
                    cls = 'bg-indigo-600 text-white border-indigo-700';
                }
            }
            if (isCurrent) {
                cls += ' ring-2 ring-offset-1 ring-indigo-500 font-extrabold scale-105';
            }
            return `<button type="button" data-quiz-goto="${idx}" class="w-8 h-8 rounded-lg border text-xs font-bold flex items-center justify-center transition ${cls}">${idx + 1}</button>`;
        };

        if (aq.isMultiCourse) {
            // Group map buttons cleanly by course
            const groups = [];
            aq.questions.forEach((q, idx) => {
                const last = groups[groups.length - 1];
                if (last && last.label === q.courseLabel) last.items.push({ q, idx });
                else groups.push({ label: q.courseLabel || q.courseName, items: [{ q, idx }] });
            });
            qEls.mapGrid.className = 'space-y-3';
            qEls.mapGrid.innerHTML = groups.map(g => `
                <div>
                    <div class="text-[11px] font-bold text-slate-600 mb-1.5">${escapeHtml(g.label)}</div>
                    <div class="flex flex-wrap gap-1.5">${g.items.map(it => buildBtn(it.q, it.idx)).join('')}</div>
                </div>`).join('');
        } else {
            qEls.mapGrid.className = 'flex flex-wrap gap-1.5';
            qEls.mapGrid.innerHTML = aq.questions.map((q, idx) => buildBtn(q, idx)).join('');
        }
    }

    function selectAnswerOption(letter) {
        const aq = qState.activeQuiz;
        if (!aq || aq.completed) return;
        const q = aq.questions[aq.currentIdx];
        if (!q) return;

        clearAutoAdvance();

        // In instant mode, lock once answered; in exam mode, allow toggling/changing freely
        if (aq.mode === 'instant' && aq.answers[q.id]) return;

        if (aq.mode === 'exam' && aq.answers[q.id] === letter) {
            delete aq.answers[q.id];
        } else {
            aq.answers[q.id] = letter;
        }

        persistCurrentQuizState();
        renderCurrentQuestion();
        renderSidebar();

        // Auto-advance: in instant mode advance on correct answer; in exam mode advance on selection
        if (aq.autoAdvance && aq.answers[q.id] && aq.currentIdx < aq.questions.length - 1) {
            const shouldAdvance = aq.mode === 'exam' || !q.correctAnswer || q.correctAnswer === 'İPTAL' || letter === q.correctAnswer;
            if (shouldAdvance) {
                qState.autoAdvanceTimer = setTimeout(() => {
                    if (qState.activeQuiz && !qState.activeQuiz.completed && qState.activeQuiz.currentIdx < qState.activeQuiz.questions.length - 1) {
                        qState.activeQuiz.currentIdx++;
                        persistCurrentQuizState();
                        renderCurrentQuestion();
                    }
                }, aq.mode === 'instant' ? 520 : 260);
            }
        }
    }

    function goToQuestion(idx) {
        const aq = qState.activeQuiz;
        if (!aq) return;
        clearAutoAdvance();
        const clamped = Math.max(0, Math.min(aq.questions.length - 1, idx));
        aq.currentIdx = clamped;
        persistCurrentQuizState();
        renderCurrentQuestion();
    }

    // =========================================================================
    // 8. SINAVI BİTİRME, AÖL SONUÇ KARNESİ & SORU İNCELEME
    // =========================================================================

    function finishActiveQuiz() {
        const aq = qState.activeQuiz;
        if (!aq) return;
        stopTimer();
        clearAutoAdvance();

        const evalRes = evaluateAolAnswers(aq.questions, aq.answers);

        // Compute per-course breakdown if multi-course exam
        let courseBreakdown = [];
        if (aq.isMultiCourse) {
            const groups = new Map();
            for (const q of aq.questions) {
                const k = q.courseKey || q.courseName;
                if (!groups.has(k)) groups.set(k, { key: k, name: q.courseLabel || q.courseName, questions: [] });
                groups.get(k).questions.push(q);
            }
            for (const g of groups.values()) {
                const subEval = evaluateAolAnswers(g.questions, aq.answers);
                courseBreakdown.push({ ...g, evalRes: subEval });
                // Record individual course stats automatically!
                if (!aq.isRetrySubset) {
                    recordQuizStat(g.key, g.name, subEval, Math.round(aq.elapsedSeconds / groups.size));
                }
            }
        } else if (!aq.isRetrySubset) {
            recordQuizStat(aq.statKey, aq.title, evalRes, aq.elapsedSeconds);
        }

        aq.completed = true;
        aq.snapshot = {
            evalRes,
            courseBreakdown,
            elapsedSeconds: aq.elapsedSeconds
        };
        persistCurrentQuizState();
        renderSidebar();
        renderResultsView();

        const bridge = getBridge();
        bridge?.trackEvent?.('aol_online_sinav_bitti', {
            puan: evalRes.score,
            gecti: evalRes.passed ? 'evet' : 'hayir',
            toplu: aq.isMultiCourse ? 'evet' : 'hayir'
        });
    }

    function renderResultsView() {
        const aq = qState.activeQuiz;
        if (!aq || !aq.snapshot) return;
        setQuizView('results');

        const { evalRes, courseBreakdown, elapsedSeconds } = aq.snapshot;

        if (qEls.resTitle) qEls.resTitle.textContent = aq.title;
        if (qEls.resSubtitle) qEls.resSubtitle.textContent = aq.subtitle || 'AÖL Online Sınav Değerlendirmesi';

        // Big AÖL Pass/Fail Banner
        if (qEls.resStatusBanner) {
            if (aq.isMultiCourse && courseBreakdown.length > 0) {
                const passedCnt = courseBreakdown.filter(c => c.evalRes.passed).length;
                const allPassed = passedCnt === courseBreakdown.length;
                qEls.resStatusBanner.className = `rounded-2xl p-4 border-2 flex flex-wrap items-center justify-between gap-3 ${allPassed ? 'bg-emerald-50 border-emerald-300 text-emerald-900' : 'bg-amber-50 border-amber-300 text-amber-950'}`;
                qEls.resStatusBanner.innerHTML = `
                    <div class="flex items-center gap-3">
                        <div class="w-12 h-12 rounded-xl font-extrabold text-lg flex items-center justify-center shrink-0 ${allPassed ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white'}">
                            ${passedCnt}/${courseBreakdown.length}
                        </div>
                        <div>
                            <div class="font-extrabold text-sm sm:text-base">${passedCnt} / ${courseBreakdown.length} Dersten GEÇTİNİZ!</div>
                            <div class="text-xs opacity-80">AÖL Kuralı: Her derste 10 sorudan en az 5 doğru (50 puan) geçer • Doğru yanlışı götürmez.</div>
                        </div>
                    </div>
                    <span class="text-xs font-bold px-3 py-1.5 rounded-full bg-white/80 border border-black/10">Genel Ort: ${evalRes.score} Puan</span>`;
            } else {
                const pass = evalRes.passed;
                const gradedN = evalRes.gradedTotal || evalRes.total || 10;
                const minPassCnt = Math.ceil(gradedN * 0.5);
                const ptsPerQ = (100 / Math.max(1, gradedN)).toFixed(1).replace('.', ',');
                let ruleSub = (evalRes.total === 10 && !evalRes.unkeyed)
                    ? 'AÖL Kuralı: 10 sorudan en az 5 doğru (50 puan) geçer • Doğru yanlışı götürmez.'
                    : `${evalRes.total} soruluk dönem testi • Soru başı ~${ptsPerQ} puan • Güncel 50 puan barajı için en az ${minPassCnt} doğru gerekir.`;
                if (evalRes.unkeyed > 0) {
                    ruleSub += ` • ${evalRes.unkeyed} soru anahtarsız (hesap dışı).`;
                }
                qEls.resStatusBanner.className = `rounded-2xl p-4 border-2 flex flex-wrap items-center justify-between gap-3 ${pass ? 'bg-emerald-50 border-emerald-300 text-emerald-900' : 'bg-rose-50 border-rose-300 text-rose-900'}`;
                qEls.resStatusBanner.innerHTML = `
                    <div class="flex items-center gap-3">
                        <div class="w-12 h-12 rounded-xl font-extrabold text-base flex items-center justify-center shrink-0 ${pass ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'}">
                            ${pass ? 'GEÇTİ' : 'KALDI'}
                        </div>
                        <div>
                            <div class="font-extrabold text-sm sm:text-base">${pass ? 'Tebrikler! AÖL Geçme Barajını Aştınız ✅' : 'Geçme Barajının Altında Kaldınız (50 Puan Gerekli) ❌'}</div>
                            <div class="text-xs opacity-80">${ruleSub}</div>
                        </div>
                    </div>
                    <span class="text-xs font-extrabold px-3 py-1.5 rounded-full bg-white/90 border border-black/10">${evalRes.correct} / ${gradedN} Doğru • ${evalRes.score} Puan</span>`;
            }
        }

        if (qEls.resScore) qEls.resScore.textContent = `${evalRes.score}`;
        if (qEls.resCorrect) qEls.resCorrect.textContent = `${evalRes.correct}`;
        if (qEls.resWrong) qEls.resWrong.textContent = `${evalRes.wrong}`;
        if (qEls.resBlank) qEls.resBlank.textContent = `${evalRes.blank}`;
        if (qEls.resTime) qEls.resTime.textContent = formatTime(elapsedSeconds);

        // Per-course breakdown table for Multi-Course exam
        if (qEls.resCourseBreakdown) {
            if (aq.isMultiCourse && courseBreakdown.length > 0) {
                qEls.resCourseBreakdown.classList.remove('hidden');
                qEls.resCourseBreakdown.innerHTML = `
                    <h4 class="text-xs font-extrabold text-slate-700 uppercase tracking-wider mb-2.5">Ders Bazlı AÖL Sonuç Tablosu</h4>
                    <div class="overflow-x-auto rounded-xl border border-slate-200">
                        <table class="w-full text-xs">
                            <thead class="bg-slate-50 text-slate-600 border-b border-slate-200">
                                <tr>
                                    <th class="text-left py-2 px-3 font-bold">Ders</th>
                                    <th class="text-center py-2 px-2 font-bold">D</th>
                                    <th class="text-center py-2 px-2 font-bold">Y</th>
                                    <th class="text-center py-2 px-2 font-bold">B</th>
                                    <th class="text-center py-2 px-2 font-bold">Puan</th>
                                    <th class="text-right py-2 px-3 font-bold">Durum</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-slate-100 bg-white">
                                ${courseBreakdown.map(c => `
                                    <tr>
                                        <td class="py-2 px-3 font-bold text-slate-800">${escapeHtml(c.name)}</td>
                                        <td class="py-2 px-2 text-center font-bold text-emerald-700">${c.evalRes.correct}</td>
                                        <td class="py-2 px-2 text-center font-bold text-rose-600">${c.evalRes.wrong}</td>
                                        <td class="py-2 px-2 text-center text-slate-500">${c.evalRes.blank}</td>
                                        <td class="py-2 px-2 text-center font-extrabold text-slate-900">${c.evalRes.score}</td>
                                        <td class="py-2 px-3 text-right">
                                            <span class="px-2 py-0.5 rounded-full text-[10.5px] font-extrabold ${c.evalRes.passed ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}">
                                                ${c.evalRes.passed ? 'GEÇTİ ✓' : 'KALDI ✗'}
                                            </span>
                                        </td>
                                    </tr>`).join('')}
                            </tbody>
                        </table>
                    </div>`;
            } else {
                qEls.resCourseBreakdown.classList.add('hidden');
            }
        }

        // Retry wrong & blank button visibility
        const wrongOrBlankCount = evalRes.wrong + evalRes.blank;
        if (qEls.btnRetryWrong) {
            qEls.btnRetryWrong.classList.toggle('hidden', wrongOrBlankCount === 0);
            qEls.btnRetryWrong.textContent = `Yanlış & Boşları Tekrar Çöz (${wrongOrBlankCount})`;
        }

        qState.reviewFilter = 'all';
        renderReviewList();
    }

    function renderReviewList() {
        const aq = qState.activeQuiz;
        if (!aq || !qEls.reviewList) return;

        // Update filter tab styles
        document.querySelectorAll('[data-quiz-rev-filter]').forEach(btn => {
            const active = btn.getAttribute('data-quiz-rev-filter') === qState.reviewFilter;
            btn.className = active
                ? 'px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-bold transition'
                : 'px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-semibold transition';
        });

        const rows = aq.questions.map((q, idx) => {
            const userAns = aq.answers[q.id] || null;
            let status = 'blank';
            if (q.correctAnswer === 'İPTAL') status = 'correct';
            else if (!q.correctAnswer) status = 'unkeyed';
            else if (!userAns) status = 'blank';
            else if (userAns === q.correctAnswer) status = 'correct';
            else status = 'wrong';
            return { q, idx, userAns, status };
        }).filter(item => qState.reviewFilter === 'all' || item.status === qState.reviewFilter);

        if (rows.length === 0) {
            qEls.reviewList.innerHTML = `<div class="text-center py-8 text-xs text-slate-400">Bu filtrede gösterilecek soru bulunmuyor.</div>`;
            return;
        }

        qEls.reviewList.innerHTML = rows.map(({ q, idx, userAns, status }) => {
            const statusMap = {
                correct: { cls: 'border-emerald-200 bg-emerald-50/40', badge: 'bg-emerald-100 text-emerald-700', label: 'Doğru ✓' },
                wrong: { cls: 'border-rose-200 bg-rose-50/40', badge: 'bg-rose-100 text-rose-700', label: 'Yanlış ✗' },
                blank: { cls: 'border-slate-200 bg-slate-50/60', badge: 'bg-slate-200 text-slate-700', label: 'Boş' },
                unkeyed: { cls: 'border-amber-200 bg-amber-50/50', badge: 'bg-amber-100 text-amber-800', label: 'Anahtar Yok' }
            };
            const st = statusMap[status];

            return `
                <div class="rounded-xl border ${st.cls} p-3.5 space-y-2.5">
                    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div class="flex items-center gap-2">
                            <span class="font-extrabold text-slate-800">Soru ${idx + 1}</span>
                            ${aq.isMultiCourse && q.courseLabel ? `<span class="text-[11px] font-semibold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md">${escapeHtml(q.courseLabel)}</span>` : ''}
                            <span class="px-2 py-0.5 rounded-full text-[10.5px] font-bold ${st.badge}">${st.label}</span>
                        </div>
                        <div class="flex items-center gap-2 text-[11.5px]">
                            <span class="text-slate-600">İşaretlediğiniz: <strong class="text-slate-900">${userAns || 'Boş'}</strong></span>
                            <span class="text-slate-300">•</span>
                            <span class="text-slate-600">Doğru Cevap: <strong class="text-emerald-700">${q.correctAnswer || 'Belirsiz'}</strong></span>
                        </div>
                    </div>
                    <div class="bg-white rounded-xl border border-slate-200 p-2 flex justify-center cursor-zoom-in" data-quiz-zoom-src="${escapeHtml(q.imageDataUrl)}">
                        <img src="${q.imageDataUrl}" alt="Soru ${idx + 1}" class="max-h-72 object-contain" loading="lazy" />
                    </div>
                </div>`;
        }).join('');
    }

    function retryWrongAndBlank() {
        const aq = qState.activeQuiz;
        if (!aq) return;
        const subset = aq.questions.filter(q => {
            if (q.correctAnswer === 'İPTAL') return false;
            const ans = aq.answers[q.id];
            return !ans || (q.correctAnswer && ans !== q.correctAnswer);
        });
        if (subset.length === 0) return;

        launchQuizSession({
            examKey: `${aq.examKey}_retry_${Date.now()}`,
            title: aq.title,
            subtitle: `Yanlış & Boşlar Tekrarı (${subset.length} Soru)`,
            statKey: aq.statKey,
            subjectKey: aq.subjectKey,
            isMultiCourse: aq.isMultiCourse,
            isRetrySubset: true,
            questions: subset.map((q, i) => ({ ...q, displayNumber: i + 1 })),
            forceFresh: true
        });
    }

    // =========================================================================
    // 9. WHATSAPP SONUÇ ÖZETİ
    // =========================================================================

    function buildQuizWhatsAppSummary() {
        const aq = qState.activeQuiz;
        if (!aq || !aq.snapshot) return '';
        const { evalRes, courseBreakdown } = aq.snapshot;
        if (aq.isMultiCourse && courseBreakdown.length > 0) {
            const passedCnt = courseBreakdown.filter(c => c.evalRes.passed).length;
            return [
                `📋 *Açık Lise Online Toplu Deneme*`,
                ...courseBreakdown.map(c =>
                    `• ${c.name}: ${c.evalRes.correct}D ${c.evalRes.wrong}Y ${c.evalRes.blank}B → *${c.evalRes.score} Puan* (${c.evalRes.passed ? 'GEÇTİ ✅' : 'KALDI ❌'})`
                ),
                '',
                `📊 Genel Ortalama: *${evalRes.score} Puan* • Geçilen Ders: *${passedCnt}/${courseBreakdown.length}*`
            ].join('\n');
        }
        return [
            `📋 *Açık Lise Online Sınav*`,
            `📚 ${aq.title}${aq.subtitle ? ` (${aq.subtitle})` : ''}`,
            `✅ Doğru: *${evalRes.correct}*  ❌ Yanlış: *${evalRes.wrong}*  ⬜ Boş: *${evalRes.blank}*`,
            `📊 Puan: *${evalRes.score} / 100* → *${evalRes.passed ? 'GEÇTİ ✅' : 'KALDI ❌'}*`
        ].join('\n');
    }

    // =========================================================================
    // 10. MODALLAR: LIGHTBOX, CEVAP ANAHTARI DÜZENLEYİCİ, BAŞARILARIM
    // =========================================================================

    function openLightbox(src) {
        if (!src || !qEls.lightboxModal || !qEls.lightboxImg) return;
        qState.lightboxZoom = 1;
        qEls.lightboxImg.src = src;
        qEls.lightboxImg.style.transform = 'scale(1)';
        qEls.lightboxModal.classList.remove('hidden');
    }

    function closeLightbox() {
        qEls.lightboxModal?.classList.add('hidden');
    }

    function setLightboxZoom(val) {
        qState.lightboxZoom = Math.max(0.6, Math.min(2.6, val));
        if (qEls.lightboxImg) qEls.lightboxImg.style.transform = `scale(${qState.lightboxZoom})`;
        if (qEls.lightboxPct) qEls.lightboxPct.textContent = `%${Math.round(qState.lightboxZoom * 100)}`;
    }

    function openAnswerKeyEditor() {
        const aq = qState.activeQuiz;
        if (!aq || !qEls.akModal || !qEls.akGrid) return;

        qEls.akGrid.innerHTML = aq.questions.map((q, idx) => `
            <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50 border border-slate-200">
                <span class="text-xs font-extrabold text-slate-700 w-12">Soru ${idx + 1}</span>
                <div class="flex items-center gap-1" data-ak-qidx="${idx}">
                    ${[...QUIZ_OPTIONS, 'İPTAL'].map(opt => {
                        const active = q.correctAnswer === opt;
                        return `<button type="button" data-ak-opt="${opt}" data-ak-idx="${idx}"
                            class="px-2.5 py-1 rounded-lg text-xs font-bold border transition ${active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-indigo-50'}">${opt === 'İPTAL' ? 'İptal' : opt}</button>`;
                    }).join('')}
                </div>
            </div>`).join('');

        qEls.akModal.classList.remove('hidden');
    }

    function openStatsModal() {
        if (!qEls.statsModal) return;
        const store = loadStatsStore();
        const sum = getGlobalStatsSummary();

        if (qEls.statsAvg) qEls.statsAvg.textContent = `${sum.avg}`;
        if (qEls.statsAttempts) qEls.statsAttempts.textContent = `${sum.totalAttempts}`;
        if (qEls.statsCourses) qEls.statsCourses.textContent = `${sum.courseCount}`;

        const entries = Object.entries(store.courses || {}).sort((a, b) => (b[1].lastDate || '').localeCompare(a[1].lastDate || ''));
        if (qEls.statsList) {
            if (entries.length === 0) {
                qEls.statsList.innerHTML = `<div class="text-center py-8 text-xs text-slate-400">Henüz tamamlanmış AÖL Online Sınav kaydınız yok.<br>Bir dersi tamamladığınızda başarı geçmişiniz burada otomatik birikir.</div>`;
            } else {
                qEls.statsList.innerHTML = entries.map(([key, e]) => {
                    const avg = e.attempts > 0 ? Math.round(e.totalScore / e.attempts) : 0;
                    const pass = (e.lastScore || 0) >= 50;
                    return `
                        <div class="p-3 rounded-xl border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3">
                            <div class="min-w-0">
                                <div class="text-xs font-bold text-slate-800 truncate">${escapeHtml(e.name)}</div>
                                <div class="text-[11px] text-slate-500 mt-0.5">${e.attempts} deneme • Ort: ${avg} puan • En yüksek: ${e.bestScore}</div>
                            </div>
                            <span class="shrink-0 text-xs font-extrabold px-2.5 py-1 rounded-lg ${pass ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}">
                                Son: ${e.lastScore} (${pass ? 'Geçti' : 'Kaldı'})
                            </span>
                        </div>`;
                }).join('');
            }
        }
        qEls.statsModal.classList.remove('hidden');
    }

    // =========================================================================
    // 11. BAŞLATMA VE OLAY DİNLEYİCİLERİ
    // =========================================================================

    function cacheElements() {
        const g = id => document.getElementById(id);
        qEls.section = g('quiz-section');
        qEls.pdfInput = g('quiz-pdf-input');
        qEls.statsImportInput = g('quiz-stats-import-input');

        qEls.viewWelcome = g('quiz-view-welcome');
        qEls.dropzone = g('quiz-dropzone');
        qEls.welcomeStatsStrip = g('quiz-welcome-stats-strip');
        qEls.welcomeStatsAvg = g('quiz-welcome-stats-avg');
        qEls.welcomeStatsMeta = g('quiz-welcome-stats-meta');

        qEls.studioShell = g('quiz-studio-shell');
        qEls.studioMain = g('quiz-studio-main');
        qEls.sidebarSearch = g('quiz-sidebar-search');
        qEls.filterBtnAll = g('quiz-filter-all');
        qEls.filterBtnSelected = g('quiz-filter-selected');
        qEls.filterBtnMulti = g('quiz-filter-multi');
        qEls.filterCountAll = g('quiz-filter-count-all');
        qEls.filterCountSelected = g('quiz-filter-count-selected');
        qEls.filterCountMulti = g('quiz-filter-count-multi');
        qEls.multiExamCard = g('quiz-multi-exam-card');
        qEls.multiExamSub = g('quiz-multi-exam-sub');
        qEls.sidebarList = g('quiz-sidebar-list');
        qEls.sidebarStatsCount = g('quiz-sidebar-stats-count');

        qEls.viewHub = g('quiz-view-hub');
        qEls.hubSummaryMeta = g('quiz-hub-summary-meta');
        qEls.hubMultiBtnWrap = g('quiz-hub-multi-wrap');
        qEls.hubMultiBtn = g('quiz-btn-hub-multi');
        qEls.hubMultiBtnLabel = g('quiz-hub-multi-label');
        qEls.hubKarmaBtn = g('quiz-btn-hub-karma');
        qEls.hubKarmaBtnLabel = g('quiz-hub-karma-label');
        qEls.hubCardsTitle = g('quiz-hub-cards-title');
        qEls.hubCourseGrid = g('quiz-hub-course-grid');

        qEls.viewLoading = g('quiz-view-loading');
        qEls.loadingTitle = g('quiz-loading-title');
        qEls.loadingStatus = g('quiz-loading-status');
        qEls.loadingBar = g('quiz-loading-bar');

        qEls.viewPlay = g('quiz-view-play');
        qEls.playTitle = g('quiz-play-title');
        qEls.playSubtitle = g('quiz-play-subtitle');
        qEls.playRetryBadge = g('quiz-play-retry-badge');
        qEls.btnModeInstant = g('quiz-btn-mode-instant');
        qEls.btnModeExam = g('quiz-btn-mode-exam');
        qEls.btnAutoAdvance = g('quiz-btn-auto-advance');
        qEls.autoAdvanceDot = g('quiz-auto-advance-dot');
        qEls.timerPill = g('quiz-timer-pill');
        qEls.timerText = g('quiz-timer-text');
        qEls.countdownBtn = g('quiz-btn-countdown');
        qEls.btnDarkCard = g('quiz-btn-dark-card');
        qEls.progressLabel = g('quiz-progress-label');
        qEls.progressBar = g('quiz-progress-bar');
        qEls.progressPct = g('quiz-progress-pct');
        qEls.questionCoursePill = g('quiz-q-course-pill');
        qEls.repeatBadge = g('quiz-q-repeat-badge');
        qEls.passageWrap = g('quiz-q-passage-wrap');
        qEls.passageImg = g('quiz-q-passage-img');
        qEls.questionImageBox = g('quiz-q-image-box');
        qEls.questionImg = g('quiz-q-img');
        qEls.cancelledBanner = g('quiz-q-cancelled-banner');
        qEls.optionsGrid = g('quiz-options-grid');
        qEls.btnPrev = g('quiz-btn-prev');
        qEls.btnNext = g('quiz-btn-next');
        qEls.btnFinishBottom = g('quiz-btn-finish-bottom');
        qEls.mapGrid = g('quiz-map-grid');

        qEls.viewResults = g('quiz-view-results');
        qEls.resTitle = g('quiz-res-title');
        qEls.resSubtitle = g('quiz-res-subtitle');
        qEls.resStatusBanner = g('quiz-res-status-banner');
        qEls.resScore = g('quiz-res-score');
        qEls.resCorrect = g('quiz-res-correct');
        qEls.resWrong = g('quiz-res-wrong');
        qEls.resBlank = g('quiz-res-blank');
        qEls.resTime = g('quiz-res-time');
        qEls.resCourseBreakdown = g('quiz-res-course-breakdown');
        qEls.btnRetryWrong = g('quiz-btn-retry-wrong');
        qEls.reviewList = g('quiz-review-list');

        qEls.lightboxModal = g('quiz-lightbox-modal');
        qEls.lightboxImg = g('quiz-lightbox-img');
        qEls.lightboxPct = g('quiz-lightbox-pct');

        qEls.akModal = g('quiz-ak-modal');
        qEls.akGrid = g('quiz-ak-grid');

        qEls.statsModal = g('quiz-stats-modal');
        qEls.statsAvg = g('quiz-stats-avg');
        qEls.statsAttempts = g('quiz-stats-attempts');
        qEls.statsCourses = g('quiz-stats-courses');
        qEls.statsList = g('quiz-stats-list');
    }

    function bindEvents() {
        const bridge = getBridge();

        // Upload PDFs directly from Quiz welcome / sidebar (stays in Quiz mode!)
        let pendingUploadFiles = null;
        const uploadModeModal = document.getElementById('quiz-upload-mode-modal');
        const uploadModeDesc = document.getElementById('quiz-upload-mode-desc');
        const closeUploadModeModal = () => {
            pendingUploadFiles = null;
            uploadModeModal?.classList.add('hidden');
        };

        const executeQuizPdfUpload = async (files, appendMode) => {
            if (!files || !files.length || !bridge) return;
            if (!appendMode) {
                stopTimer();
                clearAutoAdvance();
                qState.cropCache.clear();
                qState.smartSetCache.clear();
                qState.examStates.clear();
                qState.localSelectedKeys.clear();
                qState.expandedFolders.clear();
                qState.activeQuiz = null;
                qState.activeView = 'hub';
                qState.sidebarFilter = 'all';
                if (typeof bridge.saveQuizStateToIdb === 'function') {
                    await bridge.saveQuizStateToIdb(null);
                }
            }
            showCroppingLoader('AÖL PDF Kitapçıkları Analiz Ediliyor...', `${files.length} PDF dosyası taranıyor ve çevrimdışı hafızaya kaydediliyor...`, 35);
            // Temporarily keep user in Quiz tab
            await bridge.handleFilesUpload(files, appendMode);
            bridge.switchMainTab('quiz');
            renderSidebar();
            renderHubView();
            updateOfflineBadge();
        };

        const handleQuizPdfSelect = async (files) => {
            if (!files || !files.length || !bridge) return;
            const hasExisting = bridge.state.pdfDocs.length > 0;
            if (hasExisting && uploadModeModal) {
                pendingUploadFiles = Array.from(files);
                if (uploadModeDesc) {
                    uploadModeDesc.innerHTML = `Cihazda şu an <strong>${bridge.state.pdfDocs.length} PDF</strong> (${bridge.state.courses.length} ders) çevrimdışı kayıtlı. Yeni seçtiğiniz <strong>${pendingUploadFiles.length} PDF</strong> nasıl yüklensin?`;
                }
                uploadModeModal.classList.remove('hidden');
                refreshIcons();
                return;
            }
            await executeQuizPdfUpload(files, false);
        };

        document.getElementById('quiz-upload-mode-replace')?.addEventListener('click', () => {
            const files = pendingUploadFiles;
            closeUploadModeModal();
            if (files && files.length) executeQuizPdfUpload(files, false);
        });
        document.getElementById('quiz-upload-mode-append')?.addEventListener('click', () => {
            const files = pendingUploadFiles;
            closeUploadModeModal();
            if (files && files.length) executeQuizPdfUpload(files, true);
        });
        document.getElementById('quiz-upload-mode-cancel')?.addEventListener('click', closeUploadModeModal);
        document.getElementById('quiz-upload-mode-close')?.addEventListener('click', closeUploadModeModal);
        uploadModeModal?.addEventListener('click', (e) => { if (e.target === uploadModeModal) closeUploadModeModal(); });

        // Oturumu Temizle (Cihazdaki kayıtlı PDF'leri ve yarım kalan sınavları sıfırla)
        document.getElementById('quiz-btn-clear-session')?.addEventListener('click', async () => {
            if (!bridge || typeof bridge.clearWorkspaceSession !== 'function') return;
            const pdfCount = bridge.state.pdfDocs.length;
            const ok = confirm(
                `Cihazdaki çevrimdışı hafızada kayıtlı ${pdfCount} PDF kitapçığı ve yarım kalan sınavlar temizlenecek.\n\n(Genel Başarı İstatistikleriniz korunur.)\n\nDevam etmek istiyor musunuz?`
            );
            if (!ok) return;
            stopTimer();
            clearAutoAdvance();
            qState.cropCache.clear();
            qState.smartSetCache.clear();
            qState.examStates.clear();
            qState.localSelectedKeys.clear();
            qState.expandedFolders.clear();
            qState.activeQuiz = null;
            qState.activeView = 'hub';
            qState.sidebarFilter = 'all';
            await bridge.clearWorkspaceSession();
            renderSidebar();
            renderHubView();
            updateOfflineBadge();
            showToast('Çevrimdışı oturum hafızası temizlendi. Yeni PDF yükleyebilirsiniz.', 'info');
        });

        window.addEventListener('online', updateOfflineBadge);
        window.addEventListener('offline', updateOfflineBadge);

        qEls.pdfInput?.addEventListener('change', (e) => {
            if (e.target.files?.length) handleQuizPdfSelect(e.target.files);
            e.target.value = '';
        });

        document.getElementById('quiz-btn-select-pdf')?.addEventListener('click', () => qEls.pdfInput?.click());
        document.getElementById('quiz-sidebar-add-pdf')?.addEventListener('click', () => qEls.pdfInput?.click());

        // Dropzone drag & drop
        if (qEls.dropzone) {
            qEls.dropzone.addEventListener('dragover', (e) => {
                e.preventDefault();
                qEls.dropzone.classList.add('border-indigo-500', 'bg-indigo-50/40');
            });
            qEls.dropzone.addEventListener('dragleave', () => {
                qEls.dropzone.classList.remove('border-indigo-500', 'bg-indigo-50/40');
            });
            qEls.dropzone.addEventListener('drop', (e) => {
                e.preventDefault();
                qEls.dropzone.classList.remove('border-indigo-500', 'bg-indigo-50/40');
                const files = Array.from(e.dataTransfer?.files || []);
                const pdfs = files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
                if (pdfs.length) handleQuizPdfSelect(pdfs);
            });
        }

        // Quick launch from Sınav Hazırla selected summary
        document.getElementById('btn-quick-online-quiz')?.addEventListener('click', () => {
            if (!bridge) return;
            bridge.switchMainTab('quiz');
            const catalog = buildUnifiedCatalog();
            const sel = catalog.filter(s => s.isSelected);
            if (sel.length === 1) {
                openTermExam(sel[0].key, sel[0].terms[0].id);
            } else if (sel.length > 1) {
                qState.sidebarFilter = 'selected';
                renderSidebar();
                renderHubView();
            }
        });

        // Sidebar search & filter tabs
        qEls.sidebarSearch?.addEventListener('input', (e) => {
            qState.sidebarSearch = e.target.value || '';
            renderSidebar();
        });
        qEls.filterBtnAll?.addEventListener('click', () => { qState.sidebarFilter = 'all'; renderSidebar(); });
        qEls.filterBtnSelected?.addEventListener('click', () => { qState.sidebarFilter = 'selected'; renderSidebar(); });
        qEls.filterBtnMulti?.addEventListener('click', () => { qState.sidebarFilter = 'multi'; renderSidebar(); });

        // Multi-course launch buttons
        document.getElementById('quiz-btn-launch-multi')?.addEventListener('click', launchMultiCourseExam);
        document.getElementById('quiz-btn-hub-multi')?.addEventListener('click', launchMultiCourseExam);
        document.getElementById('quiz-btn-hub-karma')?.addEventListener('click', launchMultiCourseKarmaExam);
        document.getElementById('quiz-btn-back-hub')?.addEventListener('click', () => {
            stopTimer();
            clearAutoAdvance();
            renderHubView();
        });

        // Delegated clicks for sidebar + hub cards
        const handleCatalogClick = (e) => {
            const starBtn = e.target.closest('[data-quiz-star]');
            if (starBtn) {
                toggleSubjectSelected(starBtn.getAttribute('data-quiz-star'));
                return;
            }
            const folderBtn = e.target.closest('[data-quiz-folder]');
            if (folderBtn) {
                const key = folderBtn.getAttribute('data-quiz-folder');
                if (qState.expandedFolders.has(key)) qState.expandedFolders.delete(key);
                else qState.expandedFolders.add(key);
                renderSidebar();
                return;
            }
            const termBtn = e.target.closest('[data-quiz-open-term]');
            if (termBtn) {
                openTermExam(termBtn.getAttribute('data-quiz-subj'), termBtn.getAttribute('data-quiz-open-term'));
                return;
            }
            const smartBtn = e.target.closest('[data-quiz-open-smart]');
            if (smartBtn) {
                openSmartSetExam(smartBtn.getAttribute('data-quiz-subj'), smartBtn.getAttribute('data-quiz-open-smart'));
                return;
            }
            const buildSmartBtn = e.target.closest('[data-quiz-build-smart]');
            if (buildSmartBtn) {
                buildAndShowSmartSets(buildSmartBtn.getAttribute('data-quiz-build-smart'));
            }
        };
        qEls.sidebarList?.addEventListener('click', handleCatalogClick);
        qEls.hubCourseGrid?.addEventListener('click', handleCatalogClick);

        // Play view controls
        qEls.btnModeInstant?.addEventListener('click', () => {
            if (!qState.activeQuiz) return;
            qState.activeQuiz.mode = 'instant';
            persistCurrentQuizState();
            syncPlayHeaderUI();
            renderCurrentQuestion();
        });
        qEls.btnModeExam?.addEventListener('click', () => {
            if (!qState.activeQuiz) return;
            qState.activeQuiz.mode = 'exam';
            persistCurrentQuizState();
            syncPlayHeaderUI();
            renderCurrentQuestion();
        });
        qEls.btnAutoAdvance?.addEventListener('click', () => {
            if (!qState.activeQuiz) return;
            qState.activeQuiz.autoAdvance = !qState.activeQuiz.autoAdvance;
            persistCurrentQuizState();
            syncPlayHeaderUI();
        });
        qEls.countdownBtn?.addEventListener('click', () => {
            if (!qState.activeQuiz) return;
            qState.activeQuiz.useCountdown = !qState.activeQuiz.useCountdown;
            qEls.countdownBtn.classList.toggle('bg-indigo-600', qState.activeQuiz.useCountdown);
            qEls.countdownBtn.classList.toggle('text-white', qState.activeQuiz.useCountdown);
            qEls.countdownBtn.classList.toggle('border-indigo-600', qState.activeQuiz.useCountdown);
            qEls.countdownBtn.classList.toggle('bg-white', !qState.activeQuiz.useCountdown);
            qEls.countdownBtn.classList.toggle('text-slate-600', !qState.activeQuiz.useCountdown);
            updateTimerUI();
        });
        qEls.btnDarkCard?.addEventListener('click', () => {
            if (!qState.activeQuiz) return;
            qState.activeQuiz.darkCard = !qState.activeQuiz.darkCard;
            syncPlayHeaderUI();
        });

        qEls.optionsGrid?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-quiz-opt]');
            if (btn) selectAnswerOption(btn.getAttribute('data-quiz-opt'));
        });
        qEls.mapGrid?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-quiz-goto]');
            if (btn) goToQuestion(parseInt(btn.getAttribute('data-quiz-goto'), 10));
        });

        qEls.btnPrev?.addEventListener('click', () => qState.activeQuiz && goToQuestion(qState.activeQuiz.currentIdx - 1));
        qEls.btnNext?.addEventListener('click', () => qState.activeQuiz && goToQuestion(qState.activeQuiz.currentIdx + 1));
        document.getElementById('quiz-btn-finish-top')?.addEventListener('click', () => {
            const aq = qState.activeQuiz;
            if (!aq) return;
            const unanswered = aq.questions.length - Object.keys(aq.answers).length;
            if (unanswered > 0 && !window.confirm(`${unanswered} boş sorunuz var. Sınavı yine de bitirmek istiyor musunuz?`)) return;
            finishActiveQuiz();
        });
        qEls.btnFinishBottom?.addEventListener('click', finishActiveQuiz);

        // Zoom Lightbox
        qEls.questionImageBox?.addEventListener('click', () => {
            if (qEls.questionImg?.src) openLightbox(qEls.questionImg.src);
        });
        qEls.passageWrap?.addEventListener('click', () => {
            if (qEls.passageImg?.src) openLightbox(qEls.passageImg.src);
        });
        qEls.reviewList?.addEventListener('click', (e) => {
            const box = e.target.closest('[data-quiz-zoom-src]');
            if (box) openLightbox(box.getAttribute('data-quiz-zoom-src'));
        });
        document.getElementById('quiz-lightbox-close')?.addEventListener('click', closeLightbox);
        document.getElementById('quiz-lightbox-in')?.addEventListener('click', () => setLightboxZoom(qState.lightboxZoom + 0.25));
        document.getElementById('quiz-lightbox-out')?.addEventListener('click', () => setLightboxZoom(qState.lightboxZoom - 0.25));
        document.getElementById('quiz-lightbox-reset')?.addEventListener('click', () => setLightboxZoom(1));
        qEls.lightboxModal?.addEventListener('click', (e) => {
            if (e.target === qEls.lightboxModal) closeLightbox();
        });

        // Answer Key Editor
        document.getElementById('quiz-btn-edit-ak')?.addEventListener('click', openAnswerKeyEditor);
        document.getElementById('quiz-ak-close')?.addEventListener('click', () => qEls.akModal?.classList.add('hidden'));
        document.getElementById('quiz-ak-done')?.addEventListener('click', () => {
            qEls.akModal?.classList.add('hidden');
            renderCurrentQuestion();
            showToast('Cevap anahtarı güncellendi.', 'success');
        });
        qEls.akGrid?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-ak-opt]');
            if (!btn || !qState.activeQuiz) return;
            const idx = parseInt(btn.getAttribute('data-ak-idx'), 10);
            const opt = btn.getAttribute('data-ak-opt');
            const q = qState.activeQuiz.questions[idx];
            if (!q) return;
            q.correctAnswer = q.correctAnswer === opt ? null : opt;
            openAnswerKeyEditor();
        });

        // Results view actions
        qEls.btnRetryWrong?.addEventListener('click', retryWrongAndBlank);
        document.getElementById('quiz-btn-retry-all')?.addEventListener('click', () => {
            const aq = qState.activeQuiz;
            if (!aq) return;
            launchQuizSession({ ...aq, forceFresh: true });
        });
        document.getElementById('quiz-btn-whatsapp')?.addEventListener('click', () => {
            const txt = buildQuizWhatsAppSummary();
            if (!txt) return;
            window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(txt)}`, '_blank', 'noopener');
        });
        document.querySelectorAll('[data-quiz-rev-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                qState.reviewFilter = btn.getAttribute('data-quiz-rev-filter') || 'all';
                renderReviewList();
            });
        });

        // Stats modal & backup/restore
        document.getElementById('quiz-btn-open-stats')?.addEventListener('click', openStatsModal);
        qEls.welcomeStatsStrip?.addEventListener('click', openStatsModal);
        document.getElementById('quiz-stats-close')?.addEventListener('click', () => qEls.statsModal?.classList.add('hidden'));
        document.getElementById('quiz-stats-ok')?.addEventListener('click', () => qEls.statsModal?.classList.add('hidden'));
        document.getElementById('quiz-stats-export')?.addEventListener('click', () => {
            const store = loadStatsStore();
            const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `Selcuklu_AOL_Basari_Gecmisi_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            showToast('Başarı geçmişiniz yedeklendi.', 'success');
        });
        document.getElementById('quiz-stats-import')?.addEventListener('click', () => qEls.statsImportInput?.click());
        qEls.statsImportInput?.addEventListener('change', async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            try {
                const parsed = JSON.parse(await f.text());
                if (!parsed || typeof parsed.courses !== 'object') throw new Error('Geçersiz yedek dosyası.');
                const cur = loadStatsStore();
                for (const [k, v] of Object.entries(parsed.courses)) {
                    cur.courses[k] = v;
                }
                saveStatsStore(cur);
                openStatsModal();
                renderSidebar();
                showToast('Başarı geçmişi geri yüklendi!', 'success');
            } catch (err) {
                showToast('Yedek okunamadı: ' + err.message, 'error');
            } finally {
                e.target.value = '';
            }
        });
        document.getElementById('quiz-stats-clear')?.addEventListener('click', () => {
            if (!window.confirm('Tüm AÖL Online Sınav başarı geçmişiniz silinsin mi?')) return;
            localStorage.removeItem(STATS_STORAGE_KEY);
            openStatsModal();
            renderSidebar();
            showToast('Başarı geçmişi sıfırlandı.', 'info');
        });

        // Keyboard shortcuts when Quiz Play view is visible
        window.addEventListener('keydown', (e) => {
            if (!qEls.section || qEls.section.classList.contains('hidden')) return;
            if (e.target && /^(INPUT|TEXTAREA|SELECT)$/i.test(e.target.tagName)) return;

            if (e.key === 'Escape') {
                closeLightbox();
                qEls.akModal?.classList.add('hidden');
                qEls.statsModal?.classList.add('hidden');
                return;
            }

            if (qState.activeView !== 'play' || !qState.activeQuiz || qState.activeQuiz.completed) return;

            const k = e.key.toUpperCase();
            if (['A', 'B', 'C', 'D'].includes(k)) {
                e.preventDefault();
                selectAnswerOption(k);
            } else if (['1', '2', '3', '4'].includes(k)) {
                e.preventDefault();
                selectAnswerOption(QUIZ_OPTIONS[parseInt(k, 10) - 1]);
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                goToQuestion(qState.activeQuiz.currentIdx + 1);
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                goToQuestion(qState.activeQuiz.currentIdx - 1);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                if (qState.activeQuiz.currentIdx < qState.activeQuiz.questions.length - 1) {
                    goToQuestion(qState.activeQuiz.currentIdx + 1);
                } else {
                    finishActiveQuiz();
                }
            }
        });
    }

    function init() {
        if (qState.initialized) return;
        qState.initialized = true;
        cacheElements();
        bindEvents();
        updateStatsBadges();
        restoreQuizStateFromIdb().then(() => {
            onHostDataChanged();
            updateOfflineBadge();
        });
    }

    function onHostDataChanged() {
        if (!qState.initialized) return;
        const catalog = buildUnifiedCatalog();
        const hasSelected = catalog.some(s => s.isSelected);
        if (hasSelected && qState.sidebarFilter === 'all' && catalog.length > 20) {
            qState.sidebarFilter = 'selected';
        }
        renderSidebar();
        if (qState.activeView === 'hub' || !qState.activeQuiz) {
            renderHubView();
        }
        updateOfflineBadge();
    }

    function onTabActivated() {
        if (!qState.initialized) init();
        renderSidebar();
        if (!qState.activeQuiz || qState.activeView === 'hub') {
            renderHubView();
        }
        updateOfflineBadge();
        refreshIcons();
    }

    window.AOLQuiz = {
        init,
        onHostDataChanged,
        onTabActivated,
        updateOfflineBadge,
        cropCourseQuestions,
        buildUnifiedCatalog,
        getCanonicalSubjectKey,
        formatTermShortLabel
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
