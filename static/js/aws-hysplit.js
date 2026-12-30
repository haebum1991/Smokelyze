
import { map } from "./map-init.js";
import { moveLayerToTop } from "./layers-handler.js";
import { auth, onAuthStateChanged } from "./fb-init.js";
import * as utils from "./utils.js";
import { showErrorToast, showTaskNotification } from "./loader-ui.js"; // CRITICAL: Use loader-ui to break circular loop
import { generatePopupHTML } from "./layers-tooltip.js";
import { updateAuthButton } from "./signin.js";
import { setHysplitDrawer, addSwipeClose } from "./ui-toggles.js";
import { logUserAction } from "./fb-logging.js";
import { state as globalState } from "./ui-state.js";
import { appendGenericHelpIcon } from "./ui-param-desc.js";
import { convertToCSV, downloadFile } from "./ui-download.js";

// --- Configuration & State ---
const HYSPLIT_API_URL = "https://tiwczmnrwbmsonuap4r2fzpnsm0fqnyp.lambda-url.us-east-1.on.aws/hysplit";
const STORAGE_KEY = "smokelyze_hysplit_history";
// NOAA retired NAM on 2026-11-03 (SCN 26-47). Last NAM12 ARL file on NOAA S3 is 20261102.
const NAM12_LAST_DATE = "2026-11-02";

/**
 * Computes the UTC end date ("YYYY-MM-DD") of a HYSPLIT simulation window.
 */
function getHysplitWindowEndDate(date, time, duration, direction) {
    const [y, m, d] = date.split("-").map(Number);
    const hour = parseInt(time, 10) || 0;
    const startMs = Date.UTC(y, m - 1, d, hour);
    const endMs = (direction === "backward")
        ? startMs
        : startMs + Math.abs(duration) * 3600 * 1000;
    return new Date(endMs).toISOString().slice(0, 10);
}

/**
 * Resolves the effective meteorological dataset and any fallback reason.
 */
function resolveHysplitMet({ requested, lon, lat, date, time, duration, direction }) {
    const req = (requested === "nam12") ? "nam12" : "gdas1";
    if (req === "gdas1") {
        return { effective: "gdas1", reason: null };
    }
    const outOfDomain = lon < -152 || lon > -49 || lat > 61 || lat < 12;
    if (outOfDomain) {
        return { effective: "gdas1", reason: "out_of_domain" };
    }
    const windowEndDate = getHysplitWindowEndDate(date, time, duration, direction);
    if (windowEndDate > NAM12_LAST_DATE) {
        return { effective: "gdas1", reason: "nam12_retired" };
    }
    return { effective: "nam12", reason: null };
}

/**
 * Shows a confirmation modal when NAM12 falls back to GDAS1.
 * @param {"nam12_retired" | "out_of_domain"} reason
 * @returns {Promise<boolean>}
 */
function confirmHysplitMetFallback(reason) {
    const messages = {
        nam12_retired: {
            title: "NAM12 no longer available",
            body: "NOAA retired NAM12 on Nov 3, 2026. This simulation covers dates after Nov 2, 2026, so it will run with GDAS1 (1°) instead."
        },
        out_of_domain: {
            title: "Outside NAM12 domain",
            body: "This location is outside the NAM12 domain (e.g., Alaska, Hawaii). The simulation will run with GDAS1 (1°) instead."
        }
    };
    const copy = messages[reason] || messages.nam12_retired;

    return new Promise((resolve) => {
        const existing = document.getElementById("HysplitMetFallbackOverlay");
        if (existing) existing.remove();

        const overlay = document.createElement("div");
        overlay.id = "HysplitMetFallbackOverlay";
        overlay.className = "MapPost-modal-overlay";
        overlay.style.display = "flex";
        overlay.style.zIndex = "10010";

        overlay.innerHTML = `
<div class="MapPost-modal" style="position: relative; top: auto; bottom: auto; left: auto; transform: none; animation: none; width: min(92vw, 44rem); height: auto; min-height: 0; max-height: 90vh;">
  <div class="MapPost-modal-header">
    <h3 id="HysplitMetFallbackTitle"></h3>
    <button class="ui-btn-close" id="HysplitMetFallbackClose" style="cursor: pointer;">
      <svg width="20" height="20" style="pointer-events: none;">
        <use xlink:href="#icon-close" />
      </svg>
    </button>
  </div>
  <div class="MapPost-modal-body" style="flex: 0 0 auto; height: auto; min-height: 0;">
    <p id="HysplitMetFallbackBody" style="margin: 0; font-size: 1.4rem; line-height: 1.5; color: var(--text-main);"></p>
  </div>
  <div class="MapPost-modal-footer">
    <div class="reply-btn-wrapper">
      <button class="reply-btn-submit" id="HysplitMetFallbackContinue">Continue with GDAS1</button>
      <button class="reply-btn-cancel" id="HysplitMetFallbackCancel">Cancel</button>
    </div>
  </div>
</div>`;

        document.body.appendChild(overlay);
        document.getElementById("HysplitMetFallbackTitle").textContent = copy.title;
        document.getElementById("HysplitMetFallbackBody").textContent = copy.body;

        const cleanup = (result) => {
            document.removeEventListener("keydown", onKeyDown);
            overlay.remove();
            resolve(result);
        };

        const onKeyDown = (e) => {
            if (e.key === "Escape") cleanup(false);
        };

        document.addEventListener("keydown", onKeyDown);
        overlay.addEventListener("click", (e) => {
            if (e.target === overlay) cleanup(false);
        });
        document.getElementById("HysplitMetFallbackClose").addEventListener("click", () => cleanup(false));
        document.getElementById("HysplitMetFallbackCancel").addEventListener("click", () => cleanup(false));
        document.getElementById("HysplitMetFallbackContinue").addEventListener("click", () => cleanup(true));
    });
}

const state = {
    pendingLngLat: null,
    currentUser: null,
    history: [], // [{ runId, color, params, visible }]
    runCount: 0,
    isHysplitMode: false,
    modalBaseParams: null,
    showFlowStream: false,
    isRunning: false,
    hoverListeners: {}, // Memory Leak Guard: Track map listeners per runId
};

// --- Animation State (Module Scope to prevent Duplication) ---
let flowAnimRunning = false;
let lastFrameTime = 0;
const TARGET_FPS = 20; 
const FRAME_INTERVAL = 1000 / TARGET_FPS;
const RAINBOW_COLORS = ["#007cff", "#ff4d4d", "#2ecc71", "#e67e22", "#9b59b6", "#1abc9c", "#f1c40f"];
const LAYER_SUFFIXES = ["wall", "line", "points", "vispoints", "point", "heatmap"];

function ensureHysplitModalInDOM() {
    if (document.getElementById("HysplitModalOverlay")) return;

    const modalHtml = `
<div class="MapPost-modal-overlay" id="HysplitModalOverlay" style="display:none;">
  <div class="MapPost-modal">
    <div class="MapPost-modal-header">
      <h3 id="HysplitModalTitle">HYSPLIT Simulation</h3>
      <button class="ui-btn-close" id="HysplitModalClose" style="cursor: pointer;">
        <svg width="20" height="20" style="pointer-events: none;">
          <use xlink:href="#icon-close" />
        </svg>
      </button>
    </div>

    <div class="MapPost-modal-body">
      <div class="MapPost-form-group">
        <label>Location (lon, lat):</label>
        <div id="InputHysplitLocation"
          style="padding: 0.8rem; background: var(--sidebar-widget-bg); color: var(--card-shadow); font-weight: bold; border-radius: var(--border-radius-0p8rem); font-family: monospace;">
        </div>
      </div>

      <div class="MapPost-form-group-row">
        <div class="MapPost-form-group">
          <label for="InputHysplitDate">Input Date:</label>
          <input type="date" id="InputHysplitDate">
        </div>

        <div class="MapPost-form-group">
          <label for="InputHysplitTime">Input Time (UTC):</label>
          <select id="InputHysplitTime">
            <option value="00">00:00</option>
            <option value="01">01:00</option>
            <option value="02">02:00</option>
            <option value="03">03:00</option>
            <option value="04">04:00</option>
            <option value="05">05:00</option>
            <option value="06">06:00</option>
            <option value="07">07:00</option>
            <option value="08">08:00</option>
            <option value="09">09:00</option>
            <option value="10">10:00</option>
            <option value="11">11:00</option>
            <option value="12">12:00</option>
            <option value="13">13:00</option>
            <option value="14">14:00</option>
            <option value="15">15:00</option>
            <option value="16">16:00</option>
            <option value="17">17:00</option>
            <option value="18">18:00</option>
            <option value="19">19:00</option>
            <option value="20">20:00</option>
            <option value="21">21:00</option>
            <option value="22">22:00</option>
            <option value="23">23:00</option>
          </select>
        </div>
      </div>

      <div class="MapPost-form-group-row">
        <div class="MapPost-form-group">
          <div id="DivHysplitDuration" style="display: flex; align-items: center; justify-content: space-between;">
            <label for="InputHysplitDuration">Duration (hr):</label>
          </div>
          <input type="number" id="InputHysplitDuration" value="24" min="1" max="240">
        </div>

        <div class="MapPost-form-group">
          <div id="DivHysplitHeight" style="display: flex; align-items: center; justify-content: space-between;">
            <label for="InputHysplitHeight">Height (AGL) (m):</label>
          </div>
          <input type="number" id="InputHysplitHeight" value="500" min="10" max="10000">
        </div>
      </div>

      <div class="MapPost-form-group-row">
        <div class="MapPost-form-group">
          <div id="DivHysplitType" style="display: flex; align-items: center; justify-content: space-between; min-height: 2.4rem;">
            <label for="InputHysplitType">Run Type:</label>
          </div>
          <select id="InputHysplitType" class="MapPost-select">
            <option value="trajectory" selected>Trajectory</option>
            <option value="dispersion">Dispersion</option>
          </select>
        </div>

        <div class="MapPost-form-group">
          <div id="DivHysplitMet" style="display: flex; align-items: center; justify-content: space-between; min-height: 2.4rem;">
            <label for="InputHysplitMet">Met Type:</label>
          </div>
          <select id="InputHysplitMet" class="MapPost-select">
            <option value="gdas1" selected>GDAS1 (1°, global)</option>
            <option value="nam12">NAM12 (12 km, CONUS, until 2026-11-02)</option>
          </select>
        </div>
      </div>

      <div class="MapPost-form-group-row">
        <div class="MapPost-form-group">
          <label>Direction:</label>
          <div style="display: flex; gap: 2rem; padding: 1rem 0; justify-content: center;">
            <label style="display: flex; align-items: center; gap: 0.5rem; cursor: pointer;">
              <input type="radio" name="HysplitDirection" value="backward" checked> BWD
            </label>
            <label style="display: flex; align-items: center; gap: 0.5rem; cursor: pointer;">
              <input type="radio" name="HysplitDirection" value="forward"> FWD
            </label>
          </div>
        </div>
        <div class="MapPost-form-group"></div>
      </div>

      <!-- Dispersion specific settings (hidden by default) -->
      <div id="HysplitDispersionGroup"
        style="display: none; padding: 1rem; background: var(--sidebar-widget-bg); border-radius: var(--border-radius-0p8rem); margin-top: 1rem; border: 0.1rem solid var(--border-main);">
        <h4 style="margin: 0 0 1rem 0; font-size: 1.6rem; color: var(--card-shadow);">Dispersion Parameters:</h4>

        <div class="MapPost-form-group-row">
          <div class="MapPost-form-group">
            <div id="DivHysplitReleaseRate" style="display: flex; align-items: center; justify-content: space-between;">
              <label for="InputHysplitRate">Release Rate (kg hr-1):</label>
            </div>
            <input type="number" id="InputHysplitRate" value="5" min="0.1" step="0.1">
          </div>
          <div class="MapPost-form-group">
            <div id="DivHysplitReleaseDuration"
              style="display: flex; align-items: center; justify-content: space-between;">
              <label for="InputHysplitReleaseDuration">Release Duration (hr):</label>
            </div>
            <input type="number" id="InputHysplitReleaseDuration" value="1" min="1">
          </div>
        </div>

        <div class="MapPost-form-group-row">
          <div class="MapPost-form-group">
            <div id="DivHysplitPdiam" style="display: flex; align-items: center; justify-content: space-between;">
              <label for="InputHysplitPdiam">Ptcl Dia. (μm):</label>
            </div>
            <input type="number" id="InputHysplitPdiam" value="2.5" min="0.1" step="0.1">
          </div>
          <div class="MapPost-form-group">
            <div id="DivHysplitPdensity" style="display: flex; align-items: center; justify-content: space-between;">
              <label for="InputHysplitPdensity">Ptcl Density (g cm-3):</label>
            </div>
            <input type="number" id="InputHysplitPdensity" value="1.2" min="0.1" step="0.1">
          </div>
        </div>
      </div>

      <div
        style="margin-top: 1.5rem; font-size: 1.4rem; color: var(--text-main); border-top: 0.1rem solid var(--border-main); padding-top: 0.8rem;">
        * Note: Effective <b style="color: var(--card-shadow);">Nov 17, 2026</b>, the default meteorological dataset has
        been changed from <b style="color: var(--card-shadow);">NAM12</b> to <b
          style="color: var(--card-shadow);">GDAS1 (1°)</b> because NOAA retired NAM on Nov 3, 2026
        (replaced by RRFS at NOAA, not supported here; see
        <a href="https://www.weather.gov/media/notification/pdf_2026/scn26-47_Retirement_of_NAM_SREF_HREF_HiresW_NAM_MOS.pdf"
          target="_blank" rel="noopener noreferrer" style="color: var(--card-shadow); text-decoration: underline;">NWS SCN 26-47</a>,
        <a href="https://www.weather.gov/media/notification/pdf_2026/scn26-048_Updated_RRFS_and_REFS_Implementation.aaf.pdf"
          target="_blank" rel="noopener noreferrer" style="color: var(--card-shadow); text-decoration: underline;">NWS SCN 26-48</a>,
        and <a href="https://www.ready.noaa.gov/READYnews.php"
          target="_blank" rel="noopener noreferrer" style="color: var(--card-shadow); text-decoration: underline;">NOAA ARL READY News</a>).
        <b style="color: var(--card-shadow);">NAM12 (12 km)</b> remains selectable for the contiguous U.S. for dates up
        to <b style="color: var(--card-shadow);">Nov 2, 2026</b> (the last available
        <a href="https://noaa-oar-arl-hysplit-pds.s3.amazonaws.com/index.html#nam12/2026/11/"
          target="_blank" rel="noopener noreferrer" style="color: var(--card-shadow); text-decoration: underline;">NAM12 archive</a>).
        If NAM12 is selected outside its domain or period, GDAS1 is used instead.
        For NAM12 trajectories exceeding 72 hours, GDAS1 data is additionally used as backup to prevent domain boundary
        truncation.
        The vertical motion uses the default option (i.e., <b style="color: var(--card-shadow);">Model vertical
          velocity</b>).
        Dispersion modeling is conducted with
        <b style="color: var(--card-shadow);">minimal physical parameters</b>
        (e.g., release rate, release duration, particle diameter and density)
        due to server resource constraints.
        <b style="color: var(--card-shadow);">Use results for screening purposes only</b>.
        For detailed scientific analysis, please visit the official website:
        <a href="https://www.ready.noaa.gov/hypub-bin/trajtype.pl" target="_blank"
          style="color: var(--card-shadow); text-decoration: underline;">NOAA READY (trajectory)</a> or
        <a href="https://www.ready.noaa.gov/hypub-bin/dispasrc.pl" target="_blank"
          style="color: var(--card-shadow); text-decoration: underline;">NOAA READY (dispersion)</a>.
      </div>
    </div>

    <div class="MapPost-modal-footer">
      <div class="reply-btn-wrapper">
        <button class="reply-btn-submit" id="HysplitBtnSubmit">Run Simulation</button>
        <button class="reply-btn-cancel" id="HysplitBtnCancel">Cancel</button>
      </div>
    </div>
  </div>
</div>`;

    document.body.insertAdjacentHTML("beforeend", modalHtml);
}


// --- Initialization ---
export function initHysplit() {
    console.log("[HYSPLIT] Full Init Starting...");
    if (!map) return;
    
    ensureHysplitModalInDOM();

    // Listen for reset events from ui-reset.js (Decoupled Reset)
    document.addEventListener("smokelyze-reset-hysplit", (e) => {
        console.log("[HYSPLIT] Reset event received.");
        
        // 1. Stop active API execution if running
        if (state.isRunning && state.abortController) {
            console.log("[HYSPLIT] Aborting active simulation...");
            state.abortController.abort();
            state.isRunning = false;
            state.abortController = null;
            
            // Reset Submit Button UI immediately
            const submitBtn = document.getElementById("HysplitBtnSubmit");
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerText = "Run Simulation";
                submitBtn.style.opacity = "1";
            }
            const titleEl = document.getElementById("HysplitModalTitle");
            if (titleEl) titleEl.innerText = "HYSPLIT Simulation";
        }

        // 2. Stop map animations
        state.showFlowStream = false;
        toggleFlowAnimation(false);
        const flowCheck = document.getElementById("MapBtnHysplitFlow");
        if (flowCheck) flowCheck.checked = false;
        
        DispersionDrawerState.runId = null; // Clear active dispersion run reference
        hideDispersionDrawer(); // Ensure animator drawer is closed
        clearHysplitTrajectory(e.detail?.deleteHistory ?? false);
    });
    
    // Toggle ALL visibility event from ui-toggles.js
    window.addEventListener("hysplit-all-toggle", (e) => {
        setHysplitVisibility("all", e.detail);
    });
    
    // 0. Listen for color input changes in the history list (delegated)
    document.addEventListener("input", (e) => {
        const picker = e.target.closest(".hysplit-color-input");
        if (picker) {
            const runId = parseInt(picker.dataset.runId);
            const newColor = picker.value;
            changeHysplitColor(runId, newColor, false);
        }
    });

    document.addEventListener("change", (e) => {
        const picker = e.target.closest(".hysplit-color-input");
        if (picker) {
            const runId = parseInt(picker.dataset.runId);
            const newColor = picker.value;
            changeHysplitColor(runId, newColor, true);
        }
    });
    
    // 1. Capture coordinate from context menu (parallel to fb-MapPost)
    map.on("contextmenu", (e) => {
        state.pendingLngLat = e.lngLat;
    });

    // 4. Modal validation & UI listeners
    const modalBody = document.querySelector("#HysplitModalOverlay .MapPost-modal-body");
    if (modalBody) {
        modalBody.addEventListener("input", checkHysplitDuplicate);
        modalBody.addEventListener("change", (e) => {
            checkHysplitDuplicate();
            
            // Toggle dispersion settings / Sync defaults
            if (e.target.id === "InputHysplitType") {
                const val = e.target.value;
                const group = document.getElementById("HysplitDispersionGroup");
                if (group) group.style.display = (val === "dispersion") ? "block" : "none";

                // Sync Direction default
                const dir = (val === "dispersion") ? "forward" : "backward";
                const radio = document.querySelector(`input[name="HysplitDirection"][value="${dir}"]`);
                if (radio) radio.checked = true;
            }
        });
    }

    // 1b. Map click for Hysplit Mode
    map.on("click", (e) => {
        if (state.isHysplitMode) {
            state.pendingLngLat = e.lngLat;
            uiShowHysplitModal();
            handleHysplitModeToggle(false);
        }
    });

    // 3. Global Event Delegation
    document.body.addEventListener("click", (e) => {
        // A. Ctx Menu Button Click
        const hysplitBtn = e.target.closest("#MapPostBtnHysplit");
        if (hysplitBtn) {
            e.preventDefault();
            uiShowHysplitModal();
            return;
        }

        // B. Modal Submit
        if (e.target.closest("#HysplitBtnSubmit")) {
            e.preventDefault();
            clickOnSubmitHysplit();
            return;
        }

        // C. Modal Cancel/Close
        if (e.target.closest("#HysplitBtnCancel") || e.target.closest("#HysplitModalClose")) {
            uiHideHysplitModal();
            return;
        }

        // D. Toggle Visibility from Drawer
        const toggleBtn = e.target.closest(".hysplit-item-toggle");
        if (toggleBtn) {
            const runId = parseInt(toggleBtn.dataset.runId);
            toggleTrajectoryVisibility(runId);
            return;
        }

        // E. Remove from Drawer
        const removeBtn = e.target.closest(".hysplit-item-remove");
        if (removeBtn) {
            const runId = parseInt(removeBtn.dataset.runId);
            removeTrajectory(runId);
            return;
        }

        // F. New Hysplit from drawer button
        if (e.target.closest("#HysplitBtnNew")) {
            handleHysplitModeToggle(true);
            return;
        }

        // H. Click on Item (Re-run)
        const itemEl = e.target.closest(".Hysplit-item");
        if (itemEl && !e.target.closest("button")) {
            const runId = parseInt(itemEl.dataset.runId);
            const item = state.history.find(h => h.runId === runId);
            if (item) {
                state.pendingLngLat = { lng: item.params.lon, lat: item.params.lat };
                uiShowHysplitModal(item.params);
            }
            return;
        }

        // J. Focus Map on Receptor
        const focusBtn = e.target.closest(".hysplit-item-focus");
        if (focusBtn) {
            const runId = parseInt(focusBtn.dataset.runId);
            const item = state.history.find(h => h.runId === runId);
            if (item && map) {
            
                // E.1. Activate visibility if it is currently hidden
                if (!item.visible) {
                    toggleTrajectoryVisibility(runId);
                }

                const pt = item.data[0]; // Receptor is always index 0
                const props = {
                    date: pt.date,
                    date2: pt.date2,
                    lon: pt.lon,
                    lat: pt.lat,
                    height: pt.height?.toFixed(1) || 0,
                    pressure: pt.pressure?.toFixed(1) || "N/A",
                    color: item.color
                };

                if (utils.highlightLocation) {
                    utils.highlightLocation([pt.lon, pt.lat], props, "hysplit", 10);
                } else {
                    map.flyTo({
                        center: [item.params.lon, item.params.lat],
                        zoom: 10,
                        essential: true
                    });
                }
            }
            return;
        }

        // I. Download CSV
        const csvBtn = e.target.closest(".export-btn-csv");
        const animBtn = e.target.closest(".hysplit-item-anim");

        if (animBtn) {
            const runId = parseInt(animBtn.dataset.runId);
            const item = state.history.find(h => h.runId === runId);
            if (item) {
                if (item.params.run_type === "dispersion") {
                    if (DispersionDrawerState.runId === runId) {
                        hideDispersionDrawer();
                    } else {
                        showDispersionDrawer(runId);
                    }
                } else {
                    const willTurnOn = !item.animActive;
                    item.animActive = willTurnOn;

                    if (willTurnOn && !item.visible) {
                        toggleTrajectoryVisibility(runId);
                    }

                    if (willTurnOn && utils.highlightLocation && item.data && item.data.length > 0) {
                        const pt = item.data[0];
                        const props = { ...pt, color: item.color, run_type: "trajectory" };
                        utils.highlightLocation([pt.lon, pt.lat], props, "hysplit", 8);
                    }

                    // If any animation is active, ensure the core animator is running
                    if (willTurnOn) {
                        state.showFlowStream = true;
                        toggleFlowAnimation(true);
                    }
                }
                updateHysplitDrawerList();
            }
            return;
        }

        if (csvBtn) {
            
            if (!auth.currentUser) {
                utils.showAuthOverlay();
                return;
            }
            
            const runId = parseInt(csvBtn.dataset.runId);
            downloadTrajectoryAsCSV(runId);
            return;
        }

        // G. Clear All
        if (e.target.closest("#HysplitBtnClearAll")) {
            if (confirm("Clear all HYSPLIT simulation?")) {
                clearHysplitTrajectory();
            }
            return;
        }
    });

    // 3. Auth State Monitoring
    onAuthStateChanged(auth, (user) => {
        state.currentUser = user;
        updateAuthButton("MapPostBtnHysplit", user, "Run HYSPLIT");
        updateAuthButton("HysplitBtnNew", user, "+Simulation");

        if (user) {
            // Restore from LocalStorage when logged in
            if (map.isStyleLoaded()) {
                loadFromStorage();
            } else {
                map.once("styledata", loadFromStorage);
            }
        } else {
            // Clear map but keep LocalStorage when logged out
            clearHysplitTrajectory(false);
        }
    });

    // 4. Initialize Flow Animation (Safe check for style loading)
    if (map.isStyleLoaded()) {
        initFlowAnimation();
    } else {
        map.once("styledata", initFlowAnimation);
    }
    console.log("[HYSPLIT] Full Init Complete!");
    
    // 5. Parameter help icons
    appendGenericHelpIcon("DivHysplitDuration", "InputHysplitDuration");
    appendGenericHelpIcon("DivHysplitHeight", "InputHysplitHeight");
    appendGenericHelpIcon("DivHysplitMet", "InputHysplitMet");
    appendGenericHelpIcon("DivHysplitReleaseRate", "InputHysplitRate");
    appendGenericHelpIcon("DivHysplitReleaseDuration", "InputHysplitReleaseDuration");
    appendGenericHelpIcon("DivHysplitPdiam", "InputHysplitPdiam");
    appendGenericHelpIcon("DivHysplitPdensity", "InputHysplitPdensity");
    
    initDispersionDrawer();
}

/**
 * Ensures HYSPLIT layers are moved to the top of the map.
 * This is called by the global layers-handler.
 */
function moveHysplitToTop() {
    if (!map) return;
    state.history.forEach(item => {
        if (!item.visible) return;
        LAYER_SUFFIXES.forEach(suffix => {
            const layerId = `hysplit-layer-${suffix}-${item.runId}`;
            if (map.getLayer(layerId)) map.moveLayer(layerId);
        });
    });
    // Finally move flow animation to absolute top
    if (map.getLayer("trajflow-layer-glow")) map.moveLayer("trajflow-layer-glow");
    if (map.getLayer("trajflow-layer-core")) map.moveLayer("trajflow-layer-core");
}

function isHysplitVisible() {
    return state.history.some(item => item.visible);
}

function getHysplitHistoryCount() {
    return state.history.length;
}

function getHysplitContext() {
    return state.history
        .filter(item => item.visible)
        .map(item => `Date: ${item.params.date}, Start: ${item.params.lon}, ${item.params.lat}, Dir: ${item.params.direction}`);
}

function getHysplitHistoryData() {
    return state.history.map(item => ({
        id: item.runId,
        visible: item.visible,
        params: item.params,
        points: item.data.map(pt => ({ ...pt }))
    }));
}

// Expose to window for layers-handler.js and AI context integration
if (typeof window !== "undefined") {
    window.moveHysplitToTop = moveHysplitToTop;
    window.isHysplitVisible = isHysplitVisible;
    window.getHysplitContext = getHysplitContext;
    window.getHysplitHistoryCount = getHysplitHistoryCount;
    window.getHysplitHistoryData = getHysplitHistoryData;
    window.setHysplitVisibility = setHysplitVisibility;
}

function initFlowAnimation() {
    if (!map) return;
    if (map.getSource("trajflow-source")) return;

    map.addSource("trajflow-source", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
    });

    // Sync switch state if it was already created in ui-toggles.js
    const flowCheck = document.getElementById("MapBtnHysplitFlow");
    if (flowCheck) {
        flowCheck.checked = state.showFlowStream;
    }

    // 1. Glow Layer (Outer neon glow)
    map.addLayer({
        id: "trajflow-layer-glow",
        type: "circle",
        source: "trajflow-source",
        paint: {
            "circle-radius": [
                "interpolate", ["linear"], ["zoom"],
                3, ["*", ["get", "sizeScale"], 6],
                10, ["*", ["get", "sizeScale"], 15]
            ],
            "circle-color": ["get", "color"],
            "circle-blur": 0.8,
            "circle-opacity": ["*", ["get", "opacity"], 0.7]
        }
    });

    // 2. Core Layer (Bright inner center)
    map.addLayer({
        id: "trajflow-layer-core",
        type: "circle",
        source: "trajflow-source",
        paint: {
            "circle-radius": [
                "interpolate", ["linear"], ["zoom"],
                3, ["*", ["get", "sizeScale"], 2.5],
                10, ["*", ["get", "sizeScale"], 5]
            ],
            "circle-color": "#ffffff",
            "circle-opacity": ["get", "opacity"]
        }
    });

    // Restart animation if it was supposed to be running
    if (state.showFlowStream) {
        state._startFlowAnim();
    }
}

function animate(timestamp) {
    // Check if animation should keep running
    const hasVisible = state.showFlowStream && state.history.some(
        item => item.visible && item.animActive && item.flowCoords && item.flowCoords.length >= 2
    );

    if (!hasVisible) {
        flowAnimRunning = false;
        // Clear any leftover particles from the map
        const source = map.getSource("trajflow-source");
        if (source) source.setData({ type: "FeatureCollection", features: [] });
        return; // Fully stop the loop — CPU rests
    }
    
    // Throttling: Skip frames to enforce 20 FPS limit
    if (!timestamp) timestamp = performance.now();
    const elapsed = timestamp - lastFrameTime;
    if (elapsed < FRAME_INTERVAL) {
        requestAnimationFrame(animate);
        return;
    }
    lastFrameTime = timestamp - (elapsed % FRAME_INTERVAL);
    
    const now = performance.now();
    const duration = 2000;

    const features = [];
    state.history.forEach(item => {
        if (!item.visible || !item.animActive || !item.flowCoords || item.flowCoords.length < 2) return;

        const c = item.flowCoords;
        const streakCount = 8; // Increased for a longer, denser stream

        for (let sIdx = 0; sIdx < streakCount; sIdx++) {
            const streakOffset = (sIdx * 25); // Tightened offset for a continuous [liquid] look
            // Fix negative modulo for early page load
            let timePos = (now - streakOffset);
            let progress = (timePos % duration + duration) % duration / duration;

            const idx = progress * (c.length - 1);
            const i = Math.floor(idx);
            const next = Math.min(i + 1, c.length - 1);
            const t = idx % 1;

            const pos = [
                c[i][0] + (c[next][0] - c[i][0]) * t,
                c[i][1] + (c[next][1] - c[i][1]) * t
            ];

            const alpha = 1.0 - (sIdx / streakCount);
            const size = 1.0 - (sIdx / (streakCount * 1.5)); // Tail shrinks less aggressively

            features.push({
                type: "Feature",
                geometry: { type: "Point", coordinates: pos },
                properties: {
                    color: item.color,
                    opacity: alpha,
                    sizeScale: size
                }
            });
        }
    });

    const source = map.getSource("trajflow-source");
    if (source) {
        source.setData({ type: "FeatureCollection", features });
    }

    requestAnimationFrame(animate);
}


// Helper: restarts the animation loop only if not already running
state._startFlowAnim = () => {
    if (flowAnimRunning) return;
    console.debug("[HYSPLIT-FLOW] Animation starting...");
    flowAnimRunning = true;
    lastFrameTime = performance.now();
    requestAnimationFrame(animate);
};


export function handleHysplitModeToggle(force) {
    state.isHysplitMode = (force !== undefined) ? force : !state.isHysplitMode;
    
    // Security: Immediate login check when entering mode
    if (state.isHysplitMode && !state.currentUser) {
        utils.showAuthOverlay();
        state.isHysplitMode = false;
        return;
    }
    
    const mapEl = document.getElementById("map");
    if (state.isHysplitMode) {
        mapEl.classList.add("Hysplit-mode-cursor");
        if (showErrorToast) showErrorToast("HYSPLIT Mode: Click on the map to select a starting point.", "info");
        setHysplitDrawer(false);
    } else {
        mapEl.classList.remove("Hysplit-mode-cursor");
    }
}

// --- UI Logic ---
function uiShowHysplitModal(params = null) {

    ensureHysplitModalInDOM();

    // Hide original MapPost context menu
    const ctxMenu = document.getElementById("MapPostContextMenu");
    if (ctxMenu) ctxMenu.style.display = "none";
    
    if (!state.currentUser) {
        utils.showAuthOverlay();
        return;
    }

    const lngLat = state.pendingLngLat;
    if (!lngLat) return;

    if (state.previewMarker) state.previewMarker.remove();
    const el = document.createElement("div");
    el.className = "MapPost-pointer-preview";
    el.innerHTML = `<svg viewBox="0 0 24 24" width="40" height="40"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" fill="#007cff" stroke="white" stroke-width="1.5"/><circle cx="12" cy="10" r="3" fill="white"/></svg>`;
    state.previewMarker = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(lngLat).addTo(map);

    const modalOverlay = document.getElementById("HysplitModalOverlay");
    const locEl = document.getElementById("InputHysplitLocation");
    const dateEl = document.getElementById("InputHysplitDate");
    const dateVal = document.getElementById("datePicker")?.value || "";

    if (locEl) locEl.innerText = `${lngLat.lng.toFixed(4)}, ${lngLat.lat.toFixed(4)}`;
    if (dateEl) {
        let cleanDate = params ? params.date : dateVal;
        if (cleanDate && cleanDate.includes(" ")) cleanDate = cleanDate.split(" ")[0];
        dateEl.value = cleanDate;
    }

    if (modalOverlay) modalOverlay.style.display = "flex";

    // Set form fields if params exist
    if (params) {
        const timeEl = document.getElementById("InputHysplitTime");
        const durEl = document.getElementById("InputHysplitDuration");
        const heightEl = document.getElementById("InputHysplitHeight");

        if (timeEl) timeEl.value = params.time;
        if (durEl) durEl.value = params.duration;
        if (heightEl) heightEl.value = params.height;

        const dirRadio = document.querySelector(`input[name="HysplitDirection"][value="${params.direction}"]`);
        if (dirRadio) dirRadio.checked = true;
        
        const typeEl = document.getElementById("InputHysplitType");
        if (typeEl) {
            typeEl.value = params.run_type || "trajectory";
            const group = document.getElementById("HysplitDispersionGroup");
            if (group) group.style.display = (typeEl.value === "dispersion") ? "block" : "none";
        }

        const metEl = document.getElementById("InputHysplitMet");
        if (metEl) {
            metEl.value = params.met_requested || params.met_type || "gdas1";
        }

        if (params.run_type === "dispersion") {
            if (document.getElementById("InputHysplitRate")) document.getElementById("InputHysplitRate").value = params.species_rate || 5;
            if (document.getElementById("InputHysplitPdiam")) document.getElementById("InputHysplitPdiam").value = params.species_pdiam || 2.5;
            if (document.getElementById("InputHysplitPdensity")) document.getElementById("InputHysplitPdensity").value = params.species_density || 1.2;
            if (document.getElementById("InputHysplitReleaseDuration")) document.getElementById("InputHysplitReleaseDuration").value = params.species_duration || 1;
        }
    } else {
        const metEl = document.getElementById("InputHysplitMet");
        if (metEl) metEl.value = "gdas1";
    }

    // Set base params for change detection
    state.modalBaseParams = params;
    checkHysplitDuplicate();
}

function checkHysplitDuplicate() {
    const submitBtn = document.getElementById("HysplitBtnSubmit");
    const titleEl = document.getElementById("HysplitModalTitle");
    if (!submitBtn || !titleEl) return;

    // 알림 토스트를 띄우려면버튼이 항상 클릭 가능해야 함
    submitBtn.disabled = false;

    let baseTitle = "HYSPLIT Simulation";
    let isSame = false;

    if (state.modalBaseParams) {
        const time = document.getElementById("InputHysplitTime").value;
        const directionEl = document.querySelector('input[name="HysplitDirection"]:checked');
        const direction = directionEl ? directionEl.value : "backward";
        const duration = parseFloat(document.getElementById("InputHysplitDuration").value);
        const height = parseFloat(document.getElementById("InputHysplitHeight").value);
        const date = document.getElementById("InputHysplitDate").value;
        const run_type = document.getElementById("InputHysplitType").value;
        const metRequested = document.getElementById("InputHysplitMet")?.value || "gdas1";

        const b = state.modalBaseParams;
        isSame = (
            date === b.date &&
            time === b.time &&
            direction === b.direction &&
            duration === b.duration &&
            height === b.height &&
            run_type === (b.run_type || "trajectory") &&
            metRequested === (b.met_requested || "gdas1")
        );

        // If dispersion, check extra params
        if (isSame && run_type === "dispersion") {
            isSame = (
                parseFloat(document.getElementById("InputHysplitRate").value) === (b.species_rate || 5) &&
                parseFloat(document.getElementById("InputHysplitPdiam").value) === (b.species_pdiam || 2.5) &&
                parseFloat(document.getElementById("InputHysplitPdensity").value) === (b.species_density || 1.2) &&
                parseInt(document.getElementById("InputHysplitReleaseDuration").value) === (b.species_duration || 1)
            );
        }

        if (isSame) {
            baseTitle = "HYSPLIT Simulation (Conditions are identical)";
        }
    }

    if (state.isRunning) {
        titleEl.innerText = "HYSPLIT (Running...)";
        submitBtn.innerText = "Running...";
        submitBtn.style.opacity = "0.5";
    } else {
        titleEl.innerText = baseTitle;
        submitBtn.innerText = "Run Simulation";
        submitBtn.style.opacity = isSame ? "0.5" : "1";
    }
}

function uiHideHysplitModal() {
    const modal = document.getElementById("HysplitModalOverlay");
    if (modal) modal.style.display = "none";
    if (state.previewMarker) {
        state.previewMarker.remove();
        state.previewMarker = null;
    }
    handleHysplitModeToggle(false);
}

// --- Persistence ---
function saveToStorage() {
    try {
        // Limit storage to last 20 items to prevent hitting quota
        const toSave = state.history.slice(0, 20);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
    } catch (e) {
        console.warn("HYSPLIT: Failed to save to localStorage", e);
    }
}

function loadFromStorage() {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return;
    try {
        const history = JSON.parse(saved);

        // --- BULLETPROOF GUARD ---
        // Prevents duplicate rendering/memory leaks if Firebase triggers token refresh multiple times
        const existingRunIds = state.history.map(h => String(h.runId));

        // Render in reverse to maintain original unshift order
        history.toReversed().forEach(item => {
            if (!existingRunIds.includes(String(item.runId))) {
                renderHysplitTrajectory(item.data, item.params.direction, item.runId, true, item.params, item.color);
            }
        });
    } catch (e) {
        console.error("HYSPLIT: Error loading from storage", e);
    }
}


// --- API & Execution ---
async function clickOnSubmitHysplit() {
    
    if (state.isRunning) {
        if (showErrorToast) showErrorToast("HYSPLIT is currently running... please wait.", "warning");
        return;
    }
    
    const submitBtn = document.getElementById("HysplitBtnSubmit");
    const time = document.getElementById("InputHysplitTime").value;
    const directionEl = document.querySelector('input[name="HysplitDirection"]:checked');
    const direction = directionEl ? directionEl.value : "backward";
    const duration = parseFloat(document.getElementById("InputHysplitDuration").value);
    const height = parseFloat(document.getElementById("InputHysplitHeight").value);
    const date = document.getElementById("InputHysplitDate").value;
    const lngLat = state.pendingLngLat;
    const runType = document.getElementById("InputHysplitType").value;
    const metRequested = document.getElementById("InputHysplitMet")?.value || "gdas1";
    
    // Check for identical duplicate submission
    if (state.modalBaseParams) {
        const b = state.modalBaseParams;
        let isSame = (
            date === b.date &&
            time === b.time &&
            direction === b.direction &&
            duration === b.duration &&
            height === b.height &&
            runType === (b.run_type || "trajectory") &&
            metRequested === (b.met_requested || "gdas1")
        );

        if (isSame && runType === "dispersion") {
            isSame = (
                parseFloat(document.getElementById("InputHysplitRate").value) === (b.species_rate || 5) &&
                parseFloat(document.getElementById("InputHysplitPdiam").value) === (b.species_pdiam || 2.5) &&
                parseFloat(document.getElementById("InputHysplitPdensity").value) === (b.species_density || 1.2) &&
                parseInt(document.getElementById("InputHysplitReleaseDuration").value) === (b.species_duration || 1)
            );
        }

        if (isSame) {
            if (showErrorToast) showErrorToast("Same conditions already simulated. Please alter a field to run again.", "warning");
            return;
        }
    }
    
    if (!lngLat || !date) return alert("Missing location or date.");
    
    const lon = lngLat.lng;
    const lat = lngLat.lat;
    const { effective, reason } = resolveHysplitMet({
        requested: metRequested,
        lon,
        lat,
        date,
        time,
        duration,
        direction
    });

    if (metRequested === "nam12" && reason !== null) {
        const proceed = await confirmHysplitMetFallback(reason);
        if (!proceed) return;
    }

    // Date Guard: Met data availability depends on effective met (GDAS1 vs NAM12)
    let requiredLag = (effective === "gdas1") ? 8 : 2;
    if (direction === "forward") {
        requiredLag += Math.ceil(duration / 24);
    }
    const metLabel = (effective === "gdas1") ? "GDAS1" : "NAM12";

    const selectedDate = new Date(date + "T00:00:00");
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const daysDiff = Math.floor((today - selectedDate) / (1000 * 60 * 60 * 24));
    if (daysDiff < requiredLag) {
        const safeDateObj = new Date(today);
        safeDateObj.setDate(safeDateObj.getDate() - requiredLag);
        const safeDate = safeDateObj.toISOString().split("T")[0];
        if (showErrorToast) {
            showErrorToast(
                `${metLabel} meteorological data may not be available for this date.<br>Please set the date to <b>${safeDate}</b> or earlier.`,
                "warning"
            );
        }
        return;
    }
    
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerText = "Running...";
    }
    
    // [LEAK GUARD] Abort previous pending request if any
    if (state.abortController) {
        state.abortController.abort();
    }
    state.abortController = new AbortController();
    
    state.isRunning = true;
    
    // Close modal immediately so user can continue
    uiHideHysplitModal();
    
    const layerType = (runType === "dispersion") ? "disp" : "traj";

    logUserAction("view", {
        dataset: "hysplit",
        layer: `${layerType}-${direction}`,
        date: date,
        filename: `lon:${lngLat.lng.toFixed(3)}_lat:${lngLat.lat.toFixed(3)}_h:${height}m_d:${duration}h_met:${effective}`
    });
    
    const task = showTaskNotification("HYSPLIT Simulation", "Requesting trajectory from AWS...");

    try {
        // Get the ID token for the current user to secure the API call
        const idToken = await auth.currentUser.getIdToken(true);

        const baseParams = {
            lon: lngLat.lng,
            lat: lngLat.lat,
            date: date,
            time: time,
            direction: direction,
            duration: duration,
            height: height,
            run_type: runType,
            met_type: effective
        };

        // Add dispersion params if needed
        if (runType === "dispersion") {
            baseParams.particle_num = 500; // Fixed for server capacity
            baseParams.species_rate = parseFloat(document.getElementById("InputHysplitRate").value);
            baseParams.species_pdiam = parseFloat(document.getElementById("InputHysplitPdiam").value);
            baseParams.species_density = parseFloat(document.getElementById("InputHysplitPdensity").value);
            baseParams.species_duration = parseInt(document.getElementById("InputHysplitReleaseDuration").value);
        }

        const params = new URLSearchParams(baseParams);

        // Inject token directly into payload to bypass Netlify header stripping
        params.append("token", `Bearer ${idToken}`);

        // Modern JSON-based Lambda Request via Netlify Proxy
        const response = await fetch(HYSPLIT_API_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(Object.fromEntries(params)),
            signal: state.abortController.signal
        });

        if (!response.ok) throw new Error(`API initiation failed: ${response.status}`);
        let resultData = await response.json();

        if (resultData.status === "error") throw new Error(resultData.message || "Simulation failed");

        // --- Modern Lambda Result Support ---
        // Lambda returns result immediately ("done") through Netlify Proxy
        let finalData = null;
        if (resultData.status === "done") {
            finalData = resultData.data;
        } else {
            throw new Error(`Unexpected result from serverless backend: ${resultData.status}`);
        }

        const currentParams = {
            ...baseParams,
            met_requested: metRequested,
            met_type: resultData.met_type || effective
        };

        task.update("Rendering trajectory...", "running");
        renderHysplitTrajectory(finalData, direction, null, false, currentParams);
        task.update("Simulation complete!", "success");
        
        // [INITIAL FOCUS] Automatically fit map to the new trajectory ONLY on creation
        if (map && finalData && finalData.length > 0) {
            try {
                const first = finalData[0];
                const bounds = finalData.reduce((acc, pt) => acc.extend([pt.lon, pt.lat]), new maplibregl.LngLatBounds([first.lon, first.lat], [first.lon, first.lat]));
                map.fitBounds(bounds, { padding: 100, duration: 1500 });
            } catch (e) {
                console.warn("[HYSPLIT] Map focus failed:", e);
            }
        }
        
        // Automatically open drawer if hidden
        const drawer = document.getElementById("HysplitDrawer");
        if (drawer && !drawer.classList.contains("open")) {
            setHysplitDrawer(true);
        }
    } catch (err) {
        console.error("HYSPLIT failed:", err);
        task.update(`Failed: ${err.message}`, "error");
    } finally {
        state.isRunning = false;
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerText = "Run Simulation";
        }
    }
}

// --- Rendering & List Management ---
export function clearHysplitTrajectory(clearHistory = true) {
    console.log(`[HYSPLIT] clearing trajectory (clearHistory: ${clearHistory})`);
    if (!map) return;
    const style = map.getStyle();

    if (clearHistory) {
        state.history = [];
        saveToStorage();
    } else {
        state.history.forEach(item => {
            item.visible = false;
        });
    }

    updateHysplitDrawerList();

    // Style is undefined until the map style loads (e.g. logged-out page load).
    // Nothing to remove in that case.
    // Remove all layers starting with hysplit-
    if (style?.layers) {
        style.layers
            .filter(l => l.id.startsWith("hysplit-"))
            .forEach(l => map.removeLayer(l.id));
    }
    // Remove all sources starting with hysplit-
    if (style?.sources) {
        Object.keys(style.sources)
            .filter(id => id.startsWith("hysplit-"))
            .forEach(id => map.removeSource(id));
    }
}

function updateHysplitDrawerList() {
    const listEl = document.getElementById("HysplitDrawerList");
    if (!listEl) return;

    if (state.history.length === 0) {
        listEl.innerHTML = `<div style="padding: 2rem; text-align: center; color: var(--text-main); font-size: 1.4rem;">No trajectories yet.<br>Click a point on map or use the button above.</div>`;
        return;
    }

    listEl.innerHTML = state.history.map(item => {
        const p = item.params;
        const visibleCls = item.visible ? "active" : "";
        const eyeIcon = item.visible
            ? `<svg width="18" height="18"><use xlink:href="#icon-eye-open" /></svg>`
            : `<svg width="18" height="18"><use xlink:href="#icon-eye-closed" /></svg>`;

        const isDispersion = (p.run_type === "dispersion");
        const animActive = isDispersion 
            ? (DispersionDrawerState.runId === item.runId)
            : !!item.animActive;
        const animActiveCls = animActive ? "active" : "";

        const animIcon = animActive ? "icon-hysplit-anim" : "icon-hysplit-anim-off";
        const animBtn = `<button class="hysplit-item-anim ui-btn-close ${animActiveCls}" data-run-id="${item.runId}" title="See Animation">
                             <svg width="18" height="18"><use xlink:href="#${animIcon}" /></svg>
                           </button>`;

        return `
            <div class="Hysplit-item" data-run-id="${item.runId}" style="border-left-color: ${utils.ESML(item.color)}; border-left-width: 0.5rem;">
                <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 0.5rem;">
                    <div style="font-size: 1.3rem; font-weight: bold; color: var(--text-heading);">
                        ${utils.ESML(p.date)} ${utils.ESML(p.time)}:00 UTC
                    </div>
                    <div style="display: flex; gap: 0.5rem; align-items: center;">
                        <!-- Color picker circle swatch button -->
                        <button class="hysplit-item-color-btn ui-btn-close" style="width: 1.8rem; height: 1.8rem; border-radius: 50%; background: ${utils.ESML(item.color)}; border: 1px solid rgba(255,255,255,0.4); cursor: pointer; position: relative; padding: 0;" title="Change Color">
                            <input type="color" class="hysplit-color-input" data-run-id="${item.runId}" value="${item.color}" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer;">
                        </button>
                        ${animBtn}
                        <button class="hysplit-item-focus ui-btn-close" data-run-id="${item.runId}" title="Receptor Location">
                            <svg width="18" height="18">
                                <use xlink:href="#icon-location" />
                            </svg>
                        </button>
                        <button class="hysplit-item-toggle ui-btn-close ${visibleCls}" data-run-id="${item.runId}" title="Show on Map">
                            ${eyeIcon}
                        </button>
                        <button class="hysplit-item-remove ui-btn-close" data-run-id="${item.runId}">
                            <svg width="18" height="18"><use xlink:href="#icon-close" /></svg>
                        </button>
                    </div>
                </div>
                <div style="font-size: 1.1rem; color: var(--text-main); display: flex; justify-content: space-between; align-items: flex-end;">
                    <div>
                        <b style="color: var(--card-shadow);">Mode: ${utils.ESML(p.run_type || "trajectory")}</b><br>
                        Dir: ${utils.ESML(p.direction)} | Dur: ${utils.ESML(p.duration)}h | AGL: ${utils.ESML(p.height)}m <br>
                        Met: ${utils.ESML((p.met_type || "nam12").toUpperCase())}<br>
                        Loc: ${parseFloat(p.lon).toFixed(3)}, ${parseFloat(p.lat).toFixed(3)}
                    </div>
                    <button class="export-btn-csv" data-run-id="${item.runId}" data-original-label="⬇ .CSV">
                        ⬇ .CSV
                    </button>
                </div>
            </div>
        `;
    }).join("");
}

function changeHysplitColor(runId, newColor, isFinal = false) {
    const item = state.history.find(h => h.runId === runId);
    if (!item) return;

    item.color = newColor;

    if (isFinal) {
        saveToStorage();
    }

    // 1. Update DOM styles directly to avoid re-rendering list and breaking color picker focus
    const card = document.querySelector(`.Hysplit-item[data-run-id="${runId}"]`);
    if (card) {
        card.style.borderLeftColor = newColor;
        const colorBtn = card.querySelector(".hysplit-item-color-btn");
        if (colorBtn) colorBtn.style.backgroundColor = newColor;
    }

    // 2. Update Map layers
    if (map) {
        const isDispersion = (item.params.run_type === "dispersion");

        const updatePaint = (layerId, prop, val) => {
            if (map.getLayer(layerId)) {
                try {
                    map.setPaintProperty(layerId, prop, val);
                } catch (e) {
                    console.error(`Failed to update paint property on layer ${layerId}`, e);
                }
            }
        };

        if (isDispersion) {
            updatePaint(`hysplit-layer-point-${runId}`, "circle-color", newColor);
        } else {
            updatePaint(`hysplit-layer-wall-${runId}`, "fill-extrusion-color", newColor);
            updatePaint(`hysplit-layer-line-${runId}`, "line-color", newColor);
            updatePaint(`hysplit-layer-points-${runId}`, "circle-color", newColor);
            updatePaint(`hysplit-layer-vispoints-${runId}`, "circle-color", newColor);
            updatePaint(`hysplit-layer-point-${runId}`, "circle-stroke-color", newColor);
        }
    }
}

function setHysplitVisibility(runId, visible) {
    const items = (runId === "all") ? state.history : state.history.filter(h => String(h.runId) === String(runId));
    if (items.length === 0) return;

    items.forEach(item => {
        if (item.visible === visible) return;
        item.visible = visible;
        
        if (!visible) {
            item.animActive = false;
            if (item.params.run_type === "dispersion" && DispersionDrawerState.runId === item.runId) {
                hideDispersionDrawer();
            }
        }

        const visibility = visible ? "visible" : "none";
        const testLayer = `hysplit-layer-point-${item.runId}`;

        if (visible && !map.getLayer(testLayer)) {
            const isDispersion = (item.params.run_type === "dispersion");
            if (isDispersion) {
                drawDispersionLayers(item.runId, item.data, item.color, false);
            } else {
                drawTrajectoryLayers(item.runId, item.data, item.params.direction, item.color, false);
            }
        } else {
            const suffixes = (item.params.run_type === "dispersion") 
                ? ["heatmap", "point"] 
                : ["wall", "line", "points", "vispoints", "point"];

            suffixes.forEach(suffix => {
                const layerId = `hysplit-layer-${suffix}-${item.runId}`;
                if (map.getLayer(layerId)) {
                    map.setLayoutProperty(layerId, "visibility", visibility);
                }
            });
        }
    });

    updateHysplitDrawerList();
    if (visible && state._startFlowAnim) state._startFlowAnim();
}

function toggleTrajectoryVisibility(runId) {
    const item = state.history.find(h => h.runId === runId);
    if (!item) return;

    item.visible = !item.visible;
    
    if (!item.visible) {
        item.animActive = false;
        if (item.params.run_type === "dispersion" && DispersionDrawerState.runId === runId) {
            hideDispersionDrawer();
        }
    }

    if (item.visible) {
        const testLayer = `hysplit-layer-point-${runId}`;
        if (!map.getLayer(testLayer)) {
            const isDispersion = (item.params.run_type === "dispersion");
            if (isDispersion) {
                drawDispersionLayers(item.runId, item.data, item.color, false);
            } else {
                drawTrajectoryLayers(item.runId, item.data, item.params.direction, item.color, false);
            }
            updateHysplitDrawerList();
            return;
        }
    }

    const visibility = item.visible ? "visible" : "none";
    const suffixes = (item.params.run_type === "dispersion") 
        ? ["heatmap", "point"] 
        : ["wall", "line", "points", "vispoints", "point"];

    suffixes.forEach(suffix => {
        const layerId = `hysplit-layer-${suffix}-${runId}`;
        if (map.getLayer(layerId)) {
            map.setLayoutProperty(layerId, "visibility", visibility);
        }
    });

    updateHysplitDrawerList();
    if (item.visible) {
        if (state._startFlowAnim) state._startFlowAnim();
        // Participate in global stacking order
        moveLayerToTop("hysplit");
    }
}

function removeTrajectory(runId) {
    state.history = state.history.filter(h => h.runId !== runId);
    
    // If the removed run was active in the dispersion animator, close it
    if (DispersionDrawerState.runId === runId) {
        hideDispersionDrawer();
    }
    
    saveToStorage();
    
    // --- Memory Leak Guard: Remove Event Listeners ---
    if (state.hoverListeners[runId]) {
        const listeners = state.hoverListeners[runId];
        listeners.forEach(l => {
            map.off(l.type, l.layer, l.fn);
        });
        delete state.hoverListeners[runId];
    }

    LAYER_SUFFIXES.forEach(suffix => {
        const layerId = `hysplit-layer-${suffix}-${runId}`;
        if (map.getLayer(layerId)) map.removeLayer(layerId);
    });

    if (map.getSource(`hysplit-src-traj-${runId}`)) map.removeSource(`hysplit-src-traj-${runId}`);
    if (map.getSource(`hysplit-src-wall-${runId}`)) map.removeSource(`hysplit-src-wall-${runId}`);

    updateHysplitDrawerList();
}

/**
 * Converts trajectory data to CSV and triggers a download.
 */
function downloadTrajectoryAsCSV(runId) {
    const item = state.history.find(h => h.runId === runId);
    if (!item || !item.data) return;

    const csvContent = convertToCSV(item.data);
    if (!csvContent) return;

    const filename = `hysplit_${item.params.date}_${item.params.time}_${item.runId}.csv`;
    downloadFile(filename, csvContent);
}

function renderHysplitTrajectory(data, direction, existingRunId = null, isRestoring = false, forcedParams = null, forcedColor = null) {
    if (!map || !data || data.length === 0) return;

    const runId = existingRunId || Date.now();
    const color = forcedColor || RAINBOW_COLORS[state.runCount % RAINBOW_COLORS.length];
    if (!forcedColor) state.runCount++;

    const isDispersion = (forcedParams && forcedParams.run_type === "dispersion");

    // Draw on Map
    if (isDispersion) {
        drawDispersionLayers(runId, data, color, isRestoring);
    } else {
        drawTrajectoryLayers(runId, data, direction, color, isRestoring);
    }

    // Cache coordinates for flow animation (Exclude dispersion)
    let flowCoords = isDispersion ? [] : data.map(pt => [pt.lon, pt.lat]);
    if (direction === "backward") flowCoords.reverse();

    // Update History & Drawer
    // Update History & Drawer (Receptor is always data[0] in current API response)
    const receptorPoint = [data[0].lon, data[0].lat];
    const params = forcedParams || {
        lon: receptorPoint[0],
        lat: receptorPoint[1],
        date: data[0].date.includes(" ") ? data[0].date.split(" ")[0] : data[0].date,
        time: data[0].date2.split(" ")[1].split(":")[0],
        direction: direction,
        duration: data.length - 1,
        height: data[0].height?.toFixed(1) || 0
    };

    state.history.unshift({
        runId,
        color,
        params,
        data,
        flowCoords,
        visible: !isRestoring,
        animActive: !isRestoring // Enable animation by default on first run
    });

    // Enforce 20-item limit: remove oldest if exceeded
    if (state.history.length > 20) {
        const oldest = state.history[state.history.length - 1];
        removeTrajectory(oldest.runId);
    }

    if (!isRestoring) saveToStorage();
    updateHysplitDrawerList();
    if (state._startFlowAnim && !isRestoring) state._startFlowAnim();
    
    // Participate in global stacking order
    moveLayerToTop("hysplit");
}

/**
 * Core rendering logic: Adds trajectory sources and layers to the map.
 */
function drawTrajectoryLayers(runId, data, direction, color, isRestoring = false) {
    if (!map || !data || data.length === 0) return;

    const exaggeration = 15;
    const visibility = isRestoring ? "none" : "visible";
    let coords3D = data.map(pt => [pt.lon, pt.lat, pt.height || 0]);
    if (direction === "backward") coords3D = coords3D.reverse();
    const receptorPoint = direction === "backward" ? coords3D[coords3D.length - 1] : coords3D[0];

    // Prepare hourly points with properties for tooltips
    const hourlyFeatures = data.map(pt => ({
        type: "Feature",
        properties: {
            date: pt.date,
            date2: pt.date2,
            lon: pt.lon.toFixed(3),
            lat: pt.lat.toFixed(3),
            height: pt.height?.toFixed(1) || 0,
            pressure: pt.pressure?.toFixed(1) || "N/A"
        },
        geometry: {
            type: "Point",
            coordinates: [pt.lon, pt.lat, pt.height || 0]
        }
    }));

    // Create unique sources
    if (!map.getSource(`hysplit-src-traj-${runId}`)) {
        map.addSource(`hysplit-src-traj-${runId}`, {
            type: "geojson",
            data: {
                type: "FeatureCollection",
                features: [
                    { type: "Feature", geometry: { type: "LineString", coordinates: coords3D } },
                    { type: "Feature", geometry: { type: "Point", coordinates: receptorPoint } },
                    ...hourlyFeatures
                ]
            }
        });
    }

    // 3D Wall Features
    const wallFeatures = [];
    const NUM_SEGMENTS = 10; // Splitting each hourly block into 10 smooth steps

    for (let i = 0; i < coords3D.length - 1; i++) {
        const p1 = coords3D[i];
        const p2 = coords3D[i + 1];
        
        for (let j = 0; j < NUM_SEGMENTS; j++) {
            const t1 = j / NUM_SEGMENTS;
            const t2 = (j + 1) / NUM_SEGMENTS;
            
            // Interpolate point A (start of sub-segment)
            const lonA = p1[0] + (p2[0] - p1[0]) * t1;
            const latA = p1[1] + (p2[1] - p1[1]) * t1;
            const hA = p1[2] + (p2[2] - p1[2]) * t1;
            
            // Interpolate point B (end of sub-segment)
            const lonB = p1[0] + (p2[0] - p1[0]) * t2;
            const latB = p1[1] + (p2[1] - p1[1]) * t2;
            const hB = p1[2] + (p2[2] - p1[2]) * t2;
            
            // Average height of this tiny step
            const h = ((hA + hB) / 2) * exaggeration;
            
            wallFeatures.push({
                type: "Feature",
                properties: { height: h },
                geometry: {
                    type: "Polygon",
                    coordinates: [[
                        [lonA, latA], [lonB, latB],
                        [lonB + 0.005, latB + 0.005], [lonA + 0.005, latA + 0.005],
                        [lonA, latA]
                    ]]
                }
            });
        }
    }

    if (!map.getSource(`hysplit-src-wall-${runId}`)) {
        map.addSource(`hysplit-src-wall-${runId}`, {
            type: "geojson",
            data: { type: "FeatureCollection", features: wallFeatures }
        });
    }

    // 1. 3D Wall Layer
    map.addLayer({
        id: `hysplit-layer-wall-${runId}`,
        type: "fill-extrusion",
        source: `hysplit-src-wall-${runId}`,
        paint: {
            "fill-extrusion-color": color,
            "fill-extrusion-height": ["get", "height"],
            "fill-extrusion-opacity": 0.4
        },
        layout: { visibility }
    });

    // 2. Line Layer
    map.addLayer({
        id: `hysplit-layer-line-${runId}`,
        type: "line",
        source: `hysplit-src-traj-${runId}`,
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
            "line-color": color,
            "line-width": 3,
            "line-dasharray": [2, 1]
        },
        layout: { visibility }
    });

    // 4. Hourly Points Layer (The one we hover on)
    map.addLayer({
        id: `hysplit-layer-points-${runId}`,
        type: "circle",
        source: `hysplit-src-traj-${runId}`,
        filter: ["has", "date2"],
        paint: {
            "circle-radius": [
                "interpolate", ["linear"], ["zoom"],
                3, 4,
                10, 12,
                16, 20
            ],

            "circle-color": color,
            "circle-opacity": 0.0,
            "circle-stroke-width": 0,
        },
        layout: { visibility }
    });

    // 5. Visible Points Layer
    map.addLayer({
        id: `hysplit-layer-vispoints-${runId}`,
        type: "circle",
        source: `hysplit-src-traj-${runId}`,
        filter: ["has", "date2"],
        paint: {
            "circle-radius": [
                "interpolate", ["linear"], ["zoom"],
                3, 2,
                10, 8,
                16, 16
            ],

            "circle-color": color,
            "circle-stroke-width": 1,
            "circle-stroke-color": "#ffffff"
        },
        layout: { visibility }
    });

    // 6. Receptor point
    map.addLayer({
        id: `hysplit-layer-point-${runId}`,
        type: "circle",
        source: `hysplit-src-traj-${runId}`,
        filter: ["all", ["==", "$type", "Point"], ["!has", "date2"]],
        paint: {
            "circle-radius": [
                "interpolate", ["linear"], ["zoom"],
                3, 3,
                10, 10,
                16, 20
            ],

            "circle-color": "#ffffff",
            "circle-stroke-width": 2,
            "circle-stroke-color": color
        },
        layout: { visibility }
    });

    // Precise Hover Events (Pick closest feature among overlaps)
    const hoverLayer = `hysplit-layer-points-${runId}`;
    const onMouseMove = (e) => {
        if (globalState?.tooltipLocked) return;
        map.getCanvas().style.cursor = "pointer";
        const tooltip = document.getElementById("MapTooltip");
        if (!tooltip) return;

        let f = e.features?.[0];
        if (e.features && e.features.length > 1) {
            let minSqDist = Infinity;
            for (const feat of e.features) {
                if (feat.geometry?.type === "Point") {
                    const [lon, lat] = feat.geometry.coordinates;
                    const d2 = Math.pow(lon - e.lngLat.lng, 2) + Math.pow(lat - e.lngLat.lat, 2);
                    if (d2 < minSqDist) {
                        minSqDist = d2;
                        f = feat;
                    }
                }
            }
        }
        if (!f) return;

        const props = f.properties;
        const [fLon, fLat] = f.geometry.coordinates;
        
        // Pass coordinates and color into props for unified formatting
        props.lon = fLon;
        props.lat = fLat;
        const hItem = state.history.find(h => h.runId === runId);
        props.color = hItem ? hItem.color : color;

        tooltip.innerHTML = generatePopupHTML(props, "hysplit", false);
        tooltip.style.display = "block";

        let x = e.originalEvent.clientX + 15;
        let y = e.originalEvent.clientY + 15;
        if (x + 320 > window.innerWidth) x = e.originalEvent.clientX - 330;
        if (y + 400 > window.innerHeight) y = e.originalEvent.clientY - 410;
        tooltip.style.left = `${x / 10}rem`;
        tooltip.style.top = `${y / 10}rem`;
    };

    const onMouseLeave = () => {
        if (globalState?.tooltipLocked) return;
        map.getCanvas().style.cursor = "";
        const tooltip = document.getElementById("MapTooltip");
        if (tooltip) tooltip.style.display = "none";
    };
    
    // Exact Click Event (highlightLocation)
    const onClick = (e) => {
        let f = e.features?.[0];
        if (e.features && e.features.length > 1) {
            let minSqDist = Infinity;
            for (const feat of e.features) {
                if (feat.geometry?.type === "Point") {
                    const [lon, lat] = feat.geometry.coordinates;
                    const d2 = Math.pow(lon - e.lngLat.lng, 2) + Math.pow(lat - e.lngLat.lat, 2);
                    if (d2 < minSqDist) {
                        minSqDist = d2;
                        f = feat;
                    }
                }
            }
        }
        if (!f) return;

        const props = f.properties;
        const [fLon, fLat] = f.geometry.coordinates;
        
        props.lon = fLon;
        props.lat = fLat;
        const hItem = state.history.find(h => h.runId === runId);
        props.color = hItem ? hItem.color : color;

        if (utils.highlightLocation) {
            e.preventDefault(); // Stop click from bubbling up and triggering clearHighlight
            utils.highlightLocation([fLon, fLat], props, "hysplit", 10);
        }
    };

    // Bind listeners and register for cleanup
    map.on("mousemove", hoverLayer, onMouseMove);
    map.on("mouseleave", hoverLayer, onMouseLeave);
    map.on("click", hoverLayer, onClick);

    if (!state.hoverListeners[runId]) state.hoverListeners[runId] = [];
    state.hoverListeners[runId].push(
        { type: "mousemove", layer: hoverLayer, fn: onMouseMove },
        { type: "mouseleave", layer: hoverLayer, fn: onMouseLeave },
        { type: "click", layer: hoverLayer, fn: onClick }
    );

    // Ensure flow animation stays on top of newly added static layers
    if (map.getLayer("trajflow-layer-glow")) map.moveLayer("trajflow-layer-glow");
    if (map.getLayer("trajflow-layer-core")) map.moveLayer("trajflow-layer-core");
}

/**
 * Renders dispersion particle cloud.
 */
function drawDispersionLayers(runId, data, color, isRestoring = false) {
    if (!map || !data || data.length === 0) return;
    
    const visibility = isRestoring ? "none" : "visible";

    const features = data.map(pt => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [pt.lon, pt.lat] },
        properties: { ...pt } // Preserve ALL fields including q_ug_m3, q_kg, etc.
    }));

    if (!map.getSource(`hysplit-src-traj-${runId}`)) {
        map.addSource(`hysplit-src-traj-${runId}`, {
            type: "geojson",
            data: { type: "FeatureCollection", features }
        });
    }

    // 1. NOAA-style Heatmap Plume layer
    map.addLayer({
        id: `hysplit-layer-heatmap-${runId}`,
        type: "heatmap",
        source: `hysplit-src-traj-${runId}`,
        maxzoom: 15,
        paint: {
            // Dynamically scale weight based on concentration (q_ug_m3)
            "heatmap-weight": [
                "interpolate",
                ["linear"],
                ["get", "q_ug_m3"],
                0, 0,
                0.5, 0.3,
                2, 0.6,
                10, 1.0
            ],
            "heatmap-intensity": [
                "interpolate", ["linear"], ["zoom"],
                1, 0.5,
                12, 1.5
            ],
            "heatmap-color": [
                "interpolate", ["linear"], ["heatmap-density"],
                0, "rgba(0, 0, 255, 0)",
                0.1, "rgba(0, 255, 255, 0.4)",
                0.2, "rgba(0, 255, 0, 0.6)",
                0.4, "rgba(255, 255, 0, 0.7)",
                0.7, "rgba(255, 120, 0, 0.9)",
                0.95, "rgba(255, 0, 0, 1)" 
            ],
            "heatmap-radius": [
                "interpolate", ["linear"], ["zoom"],
                2, 5,
                10, 18
            ],
            "heatmap-opacity": 0.8
        },
        layout: { visibility }
    });

    // 2. Individual Particles (Circle Layer) - for detailed view when zoomed in
    map.addLayer({
        id: `hysplit-layer-point-${runId}`,
        type: "circle",
        source: `hysplit-src-traj-${runId}`,
        minzoom: 8,
        paint: {
            "circle-radius": [
                "interpolate", ["linear"], ["zoom"],
                9, 1.5,
                16, 6
            ],
            "circle-color": color,
            "circle-opacity": [
                "interpolate", ["linear"], ["zoom"],
                8, 0,
                11, 0.7
            ],
            "circle-stroke-width": 0.5,
            "circle-stroke-color": "#ffffff"
        },
        layout: { visibility }
    });
    
    // --- Tooltip & Interaction ---
    const hoverLayer = `hysplit-layer-point-${runId}`;
    const onMouseMove = (e) => {
        if (globalState?.tooltipLocked) return;
        map.getCanvas().style.cursor = "pointer";
        const tooltip = document.getElementById("MapTooltip");
        if (!tooltip) return;

        const f = e.features?.[0];
        if (!f) return;

        const props = f.properties;
        const [fLon, fLat] = f.geometry.coordinates;

        // Ensure these are treated as numbers and formatted
        props.lon = fLon;
        props.lat = fLat;
        const hItem = state.history.find(h => h.runId === runId);
        props.color = hItem ? hItem.color : color;
        props.run_type = "dispersion";

        tooltip.innerHTML = generatePopupHTML(props, "hysplit", false);
        tooltip.style.display = "block";

        let x = e.originalEvent.clientX + 15;
        let y = e.originalEvent.clientY + 15;
        if (x + 320 > window.innerWidth) x = e.originalEvent.clientX - 330;
        if (y + 400 > window.innerHeight) y = e.originalEvent.clientY - 410;
        tooltip.style.left = `${x / 10}rem`;
        tooltip.style.top = `${y / 10}rem`;
    };

    const onMouseLeave = () => {
        if (globalState?.tooltipLocked) return;
        map.getCanvas().style.cursor = "";
        const tooltip = document.getElementById("MapTooltip");
        if (tooltip) tooltip.style.display = "none";
    };

    const onClick = (e) => {
        const f = e.features?.[0];
        if (!f) return;
        const [fLon, fLat] = f.geometry.coordinates;
        const hItem = state.history.find(h => h.runId === runId);
        const props = { ...f.properties, lon: fLon, lat: fLat, color: hItem ? hItem.color : color, run_type: "dispersion" };

        if (utils.highlightLocation) {
            e.preventDefault();
            utils.highlightLocation([fLon, fLat], props, "hysplit", 10);
        }
    };

    // Bind listeners and register for cleanup
    map.on("mousemove", hoverLayer, onMouseMove);
    map.on("mouseleave", hoverLayer, onMouseLeave);
    map.on("click", hoverLayer, onClick);

    if (!state.hoverListeners[runId]) state.hoverListeners[runId] = [];
    state.hoverListeners[runId].push(
        { type: "mousemove", layer: hoverLayer, fn: onMouseMove },
        { type: "mouseleave", layer: hoverLayer, fn: onMouseLeave },
        { type: "click", layer: hoverLayer, fn: onClick }
    );
}

/**
 * Toggles the visibility of the flow animation layers.
 */
export function toggleFlowAnimation(show) {
    const visibility = show ? "visible" : "none";
    if (map.getLayer("trajflow-layer-glow")) map.setLayoutProperty("trajflow-layer-glow", "visibility", visibility);
    if (map.getLayer("trajflow-layer-core")) map.setLayoutProperty("trajflow-layer-core", "visibility", visibility);
    if (show && state._startFlowAnim) state._startFlowAnim();
}

// --- Dispersion Animation Controller ---
let DispersionDrawerState = {
    isRunning: false,
    intervalId: null,
    currentStep: 0,
    steps: [], // Array of unique date2 strings
    runId: null,
    data: null
};

function ensureDispersionDrawerInDOM() {
    if (document.getElementById("DispersionDrawer")) return;

    const drawerHtml = `
<style id="DispersionDrawerStyles">
  #DispersionDrawer {
    z-index: calc(var(--z-highest) - 1);
    transition: opacity 0.3s ease, visibility 0.3s ease;
    transform: none;
    top: calc(var(--header-height-total) + var(--toolbar-date-height));
    right: 10rem;
  }
  #DispersionDrawer.collapsed {
    opacity: 0;
    visibility: hidden;
    transform: none;
    pointer-events: none;
  }
  #DispersionDrawer:not(.collapsed) {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
  }
  #DispersionDrawer .accordion-header {
    cursor: move;
    user-select: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  #DispersionDrawerHeaderDraggable .accordion-title {
    flex: 1;
    white-space: nowrap;
  }
  #DispersionDrawerHeaderDraggable:hover .ui-handle-draggable {
    opacity: 0.8;
  }
  .ui-handle-draggable {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0.4;
    transition: opacity 0.3s;
    padding: 0 1rem;
    cursor: grab;
  }
  .ui-handle-draggable:active {
    cursor: grabbing;
  }
  #DispersionDrawer .accordion {
    display: flex;
    flex-direction: column;
    box-shadow: 0 0.5rem 2rem rgba(0, 0, 0, 0.3);
    border-radius: var(--border-radius-0p8rem);
    position: relative;
    overflow: hidden;
    max-height: calc(100vh - var(--header-height-total) - var(--footer-height));
    height: max-content;
    min-height: max-content;
  }
  #DispersionDrawerBody {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding: 1.2rem;
    overflow-y: auto;
  }
  #DispersionDrawerControls {
    display: flex;
    align-items: center;
    gap: 1rem;
  }
  #DispersionDrawerPlayBtn {
    background: var(--map-accordion-gradient-start);
    color: var(--color-white);
    border: none;
    border-radius: 50%;
    width: 3.6rem;
    height: 3.6rem;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: transform 0.2s;
  }
  #DispersionDrawerPlayBtn:hover {
    transform: scale(1.1);
  }
  #DispersionDrawerPlayBtn:active {
    transform: scale(0.95);
  }
  #DispersionDrawerStepDisplay {
    font-size: 1.4rem;
    color: var(--text-main);
    margin-bottom: 0.2rem;
  }
  #DispersionDrawerTimeDisplay {
    font-size: 1.6rem;
    font-weight: bold;
    color: var(--text-heading);
  }
  #DispersionDrawerMassDisplay {
    font-size: 1.4rem;
    margin-top: 0.2rem;
  }
  #DispersionDrawerMeta {
    font-size: 1.3rem; 
    margin-top: 0.4rem; 
    padding-top: 0.4rem; 
    border-top: 0.1rem solid var(--border-main);
  }
  #DispersionDrawerSlider {
    flex: 1;
    cursor: pointer;
  }
  @media (max-width: 1024px) {
    #DispersionDrawer {
      top: auto !important;
      bottom: 0 !important;
      right: 0 !important;
      left: 0 !important;
      width: 100% !important;
      transition: transform 0.3s ease-out;
      opacity: 1 !important;
      visibility: visible !important;
    }
    #DispersionDrawer.collapsed {
      transform: translateY(100%);
    }
    #DispersionDrawer:not(.collapsed) {
      transform: translateY(0);
    }
    #DispersionDrawer .accordion-header {
      cursor: default;
    }
    #DispersionDrawer .accordion {
      resize: none;
      width: 100%;
      border-radius: var(--border-radius-0p8rem) var(--border-radius-0p8rem) 0 0;
      box-shadow: 0 -0.5rem 2rem rgba(0, 0, 0, 0.2);
    }
    .ui-handle-draggable {
      display: none;
    }
  }
</style>
<div class="accordion-page collapsed" id="DispersionDrawer">
  <div class="accordion">
    <div class="accordion-header" id="DispersionDrawerHeaderDraggable">
      <div style="display: flex; align-items: center; gap: 0.8rem;">
        <svg width="20" height="20" style="color: var(--text-main); pointer-events: none;">
          <use xlink:href="#icon-hysplit" />
        </svg>
        <span class="accordion-title">Dispersion Animator</span>
      </div>
      <div class="ui-handle-draggable">
        <svg width="20" height="20" style="color: var(--text-main); pointer-events: none;">
          <use xlink:href="#icon-drag-handle" />
        </svg>
      </div>
      <button id="DispersionDrawerClose" class="ui-btn-close" style="cursor: pointer;">
        <svg width="20" height="20" style="pointer-events: none;">
          <use xlink:href="#icon-close" />
        </svg>
      </button>
    </div>
    <div id="DispersionDrawerBody">
      <div id="DispersionDrawerInfo">
        <div id="DispersionDrawerStepDisplay">Step: 0 / 0</div>
        <div id="DispersionDrawerTimeDisplay">Current: ...</div>
        <div id="DispersionDrawerMassDisplay"></div>
        <div id="DispersionDrawerMeta"></div>
      </div>
      <div id="DispersionDrawerControls">
        <button id="DispersionDrawerPlayBtn" title="Play/Pause">
          <svg width="24" height="24" fill="currentColor" style="pointer-events: none;">
            <path id="DispersionDrawerPlayIcon" d="M8 5v14l11-7z" />
          </svg>
        </button>
        <input type="range" id="DispersionDrawerSlider" min="0" max="0" value="0" step="1">
      </div>
    </div>
  </div>
</div>`;

    document.body.insertAdjacentHTML("beforeend", drawerHtml);
}

function initDispersionDrawer() {
    if (window._dispersionInitialized) return;
    
    ensureDispersionDrawerInDOM();
    
    const playBtn = document.getElementById("DispersionDrawerPlayBtn");
    const slider = document.getElementById("DispersionDrawerSlider");
    const closeBtn = document.getElementById("DispersionDrawerClose");

    if (playBtn) playBtn.addEventListener("click", toggleDispersionDrawerPlayback);
    if (slider) slider.addEventListener("input", (e) => {
        stopDispersionDrawerPlayback();
        updateDispersionFrame(parseInt(e.target.value));
    });
    if (closeBtn) closeBtn.addEventListener("click", hideDispersionDrawer);

    const drawer = document.getElementById("DispersionDrawer");
    const header = document.getElementById("DispersionDrawerHeaderDraggable");

    if (drawer && header) {
        makeDraggable(drawer, header);
        addSwipeClose(drawer, {
            direction: "down",
            onClose: hideDispersionDrawer
        });
    }

    window._dispersionInitialized = true;
}

function showDispersionDrawer(runId) {

    ensureDispersionDrawerInDOM();
    initDispersionDrawer();

    // If another run was already open in the drawer, clean up its map state first
    if (DispersionDrawerState.runId && DispersionDrawerState.runId !== runId) {
        hideDispersionDrawer();
    }
    
    const item = state.history.find(h => h.runId === runId);
    if (!item || !item.data) return;
    
    // E.1. Activate visibility if it is currently hidden
    if (!item.visible) {
        toggleTrajectoryVisibility(runId);
    }

    // Receptor location (hour.inc = 0 is usually data[0])
    if (utils.highlightLocation) {
        const pt = item.data[0];
        const props = {
            ...pt,
            color: item.color,
            run_type: "dispersion"
        };
        utils.highlightLocation([pt.lon, pt.lat], props, "hysplit", 8);
    }

    DispersionDrawerState.runId = runId;
    DispersionDrawerState.data = item.data;
    
    // Extract unique time steps (date2)
    const uniqueSteps = [...new Set(item.data.map(pt => pt.date2))].sort((a, b) => new Date(a) - new Date(b));
    DispersionDrawerState.steps = uniqueSteps;
    DispersionDrawerState.currentStep = 0;

    const modal = document.getElementById("DispersionDrawer");
    const slider = document.getElementById("DispersionDrawerSlider");
    if (modal) {
        modal.classList.remove("collapsed");
        
        // Close competing accordions on mobile to avoid overlap
        if (window.innerWidth <= 1024) {
            // Close Layer accordion
            const layerAccordion = document.getElementById("AccordionPage");
            if (layerAccordion && !layerAccordion.classList.contains("collapsed")) {
                document.getElementById("AccordionToggle")?.click();
            }
            // Close Hysplit drawer
            const hysplitDrawer = document.getElementById("HysplitDrawer");
            if (hysplitDrawer && hysplitDrawer.classList.contains("open")) {
                setHysplitDrawer(false);
            }
        }
        
        // Apply color indicator (matching history item style)
        const accordion = modal.querySelector(".accordion");
        if (accordion) accordion.style.borderLeft = `0.5rem solid ${utils.ESML(item.color)}`;
    }
    
    const meta = document.getElementById("DispersionDrawerMeta");
    const massEl = document.getElementById("DispersionDrawerMassDisplay");
    if (massEl) massEl.replaceChildren();
    if (meta) {
        const p = item.params;
        const dirLabel = p.direction === "backward" ? "Backward" : "Forward";
        meta.innerHTML = `<span style="color: var(--text-main);">Base:</span> <span style="color: var(--card-shadow);">${utils.ESML(p.date)} ${utils.ESML(p.time)}:00 UTC</span><br> 
                          <span style="color: var(--text-main);">Dir:</span> <span style="color: var(--card-shadow);">${utils.ESML(dirLabel)}</span>`;
    }
    if (slider) {
        slider.max = uniqueSteps.length - 1;
        slider.value = 0;
    }

    updateDispersionFrame(0);
}

function toggleDispersionDrawerPlayback() {
    if (DispersionDrawerState.isRunning) {
        stopDispersionDrawerPlayback();
    } else {
        startDispersionDrawerPlayback();
    }
}

function startDispersionDrawerPlayback() {
    if (DispersionDrawerState.isRunning) return;
    DispersionDrawerState.isRunning = true;
    updateDispersionPlayIcon(true);

    DispersionDrawerState.intervalId = setInterval(() => {
        let next = DispersionDrawerState.currentStep + 1;
        if (next >= DispersionDrawerState.steps.length) {
            next = 0; // Loop back
        }
        updateDispersionFrame(next);
    }, 200);
}

function stopDispersionDrawerPlayback() {
    if (!DispersionDrawerState.isRunning) return;
    DispersionDrawerState.isRunning = false;
    updateDispersionPlayIcon(false);
    if (DispersionDrawerState.intervalId) {
        clearInterval(DispersionDrawerState.intervalId);
        DispersionDrawerState.intervalId = null;
    }
}

function updateDispersionPlayIcon(playing) {
    const icon = document.getElementById("DispersionDrawerPlayIcon");
    if (!icon) return;
    if (playing) {
        // Pause icon path
        icon.setAttribute("d", "M6 19h4V5H6v14zm8-14v14h4V5h-4z");
    } else {
        // Play icon path
        icon.setAttribute("d", "M8 5v14l11-7z");
    }
}

function hideDispersionDrawer() {
    stopDispersionDrawerPlayback();
    const modal = document.getElementById("DispersionDrawer");
    if (modal) modal.classList.add("collapsed");
    
    // Restore full data view on closing
    if (DispersionDrawerState.runId) {
        const item = state.history.find(h => h.runId === DispersionDrawerState.runId);
        if (item && item.visible) {
            const source = map.getSource(`hysplit-src-traj-${item.runId}`);
            if (source) {
                const features = item.data.map(pt => ({
                    type: "Feature",
                    geometry: { type: "Point", coordinates: [pt.lon, pt.lat] },
                    properties: { ...pt }
                }));
                source.setData({ type: "FeatureCollection", features });
            }
        }
    }
    
    // Reset active state to refresh icons in drawer list
    DispersionDrawerState.runId = null;
    updateHysplitDrawerList();
}

function updateDispersionFrame(index) {
    DispersionDrawerState.currentStep = index;
    const timeStr = DispersionDrawerState.steps[index];
    const data = DispersionDrawerState.data;

    // Update UI
    const timeDisplay = document.getElementById("DispersionDrawerTimeDisplay");
    const stepDisplay = document.getElementById("DispersionDrawerStepDisplay");
    const slider = document.getElementById("DispersionDrawerSlider");
    const massEl = document.getElementById("DispersionDrawerMassDisplay");
    const meta = document.getElementById("DispersionDrawerMeta");

    if (stepDisplay) stepDisplay.innerText = `Step: ${index + 1} / ${DispersionDrawerState.steps.length}`;
    if (timeDisplay) {
        timeDisplay.innerHTML = `<span style="color: var(--text-main);">Current:</span> <span style="color: var(--card-shadow);">${utils.ESML(timeStr)} UTC</span>`;
    }
    if (slider) slider.value = index;

    // Update Map Layer for this run
    const runId = DispersionDrawerState.runId;
    const source = map.getSource(`hysplit-src-traj-${runId}`);
    if (source) {
        const filtered = data.filter(pt => pt.date2 === timeStr);
        
        // Calculate total for the current step (Only trust q_kg for Total Mass)
        let totalValue = 0;
        let hasQkg = false;
        if (filtered.length > 0 && filtered[0].q_kg !== undefined) {
            hasQkg = true;
            totalValue = filtered.reduce((acc, pt) => acc + (parseFloat(pt.q_kg) || 0), 0);
        }

        if (massEl) {
            if (hasQkg) {
                const expStr = totalValue.toExponential(3);
                const [mantissa, exponent] = expStr.split("e");
                const formattedExponent = exponent.replace("+", "");
                const formattedMass = `${utils.ESML(mantissa)} &times; 10<sup>${utils.ESML(formattedExponent)}</sup>`;
                massEl.innerHTML = `<span style="color: var(--text-main);">Total Mass:</span> <b style="color: var(--card-shadow);">${formattedMass}</b> <span style="color: var(--text-main);">kg</span>`;
                massEl.style.display = "block";
            } else {
                massEl.style.display = "none";
            }
        }

        if (meta) {
            const item = state.history.find(h => h.runId === runId);
            const p = item.params;
            const dirLabel = p.direction === "backward" ? "Backward" : "Forward";
            meta.innerHTML = `<span style="color: var(--text-main);">Base:</span> <span style="color: var(--card-shadow);">${utils.ESML(p.date)} ${utils.ESML(p.time)}:00 UTC</span><br>
                              <span style="color: var(--text-main);">Dir:</span> <span style="color: var(--card-shadow);">${utils.ESML(dirLabel)}</span>`;
        }

        const features = filtered.map(pt => ({
            type: "Feature",
            geometry: { type: "Point", coordinates: [pt.lon, pt.lat] },
            properties: { ...pt }
        }));
        source.setData({ type: "FeatureCollection", features });
    }
}

/**
 * Utility for making elements draggable (Floating Modals)
 */
function makeDraggable(el, handle) {
    if (!el || !handle) return;
    let pos1 = 0, pos2 = 0, pos3 = 0, pos4 = 0;
    
    handle.onmousedown = dragMouseDown;

    function dragMouseDown(e) {
        if (window.innerWidth <= 1024) return;
        if (e.target.closest("button")) return;
        e.preventDefault();
        pos3 = e.clientX;
        pos4 = e.clientY;
        document.onmouseup = closeDragElement;
        document.onmousemove = elementDrag;
    }

    function elementDrag(e) {
        e.preventDefault();
        pos1 = pos3 - e.clientX;
        pos2 = pos4 - e.clientY;
        pos3 = e.clientX;
        pos4 = e.clientY;
        el.style.top = (el.offsetTop - pos2) + "px";
        el.style.left = (el.offsetLeft - pos1) + "px";
        el.style.right = "auto"; // Unlock from fixed right
        el.style.bottom = "auto";
    }

    function closeDragElement() {
        document.onmouseup = null;
        document.onmousemove = null;
    }
}

