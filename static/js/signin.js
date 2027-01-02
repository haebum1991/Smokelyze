
import * as fb from "./fb-init.js";
import * as utils from "./utils.js";
import { convertToCSV, downloadFile } from "./ui-download.js";

const {
    auth, db, onAuthStateChanged, signInWithPopup, signOut, googleProvider,
    doc, setDoc, getDoc, collection, addDoc, serverTimestamp,
    query, where, getDocs, updateDoc, arrayUnion, arrayRemove, writeBatch,
    signInWithEmailAndPassword, createUserWithEmailAndPassword, sendEmailVerification, sendPasswordResetEmail
} = fb;

const unauthContainer = document.getElementById("ProfileBoxUnauthenticated");
const authContainer = document.getElementById("ProfileBoxAuthenticated");
const navAuthBtn = document.getElementById("NavBtnAuth");

const profileDrop = document.getElementById("ProfileDropdown");
const profileUserBtn = document.getElementById("ProfileBtnUser");
const profileProfileBtn = document.getElementById("ProfileBtnProfile");
const profileSettingsBtn = document.getElementById("ProfileBtnSettings");
const profileLogoutBtn = document.getElementById("ProfileBtnLogout");

const profileModal = document.getElementById("ProfilePage");
const profileCloseBtn = document.getElementById("ProfileBtnClose");
const profileSaveBtn = document.getElementById("ProfileBtnSave");
const profileMsg = document.getElementById("ProfileMessage");
const profileUidInput = document.getElementById("ProfileUID");
const profileCopyUidBtn = document.getElementById("ProfileBtnCopyUID");

const settingsModal = document.getElementById("SettingsPage");
const settingsCloseBtn = document.getElementById("SettingsBtnClose");

const authOverlay = document.getElementById("AuthOverlay");
const authCloseBtn = document.getElementById("AuthBtnClose");
const authLoginBtn = document.getElementById("AuthBtnLogin");
const authSkipBtn = document.getElementById("AuthBtnSkip");
const benefitsToggle = document.getElementById("AuthBtnBenefits");
const backToLoginBtn = document.getElementById("AuthBackToLogin");
const mainView = document.getElementById("AuthViewMain");
const benefitsView = document.getElementById("AuthViewBenefits");
const cardHeaderTitle = document.querySelector("#AuthOverlay .auth-card-header h3");

// Role Selection Modal
const roleOverlay = document.getElementById("RoleSelectionOverlay");
const roleGrid = document.getElementById("RoleGrid");
const roleSaveBtn = document.getElementById("RoleBtnSave");
const roleSkipBtn = document.getElementById("RoleBtnSkip");
const roleAffInput = document.getElementById("RoleAffiliation");

onAuthStateChanged(auth, async (user) => {

    if (user && !user.emailVerified) {
        try {
            await user.reload();
        } catch (reloadErr) {
            console.warn("Auto-reload verification status failed:", reloadErr);
        }
    }

    const freshUser = auth.currentUser;

    if (freshUser && freshUser.emailVerified) {
        // UI Switch
        if (unauthContainer) unauthContainer.style.display = "none";
        if (authContainer) authContainer.style.display = "flex";
        sessionStorage.setItem("auth-last-state", "in");

        // Profile Button Update (Photo or Initial)
        if (profileUserBtn) {
            const currentPhoto = profileUserBtn.querySelector("img")?.src;
            if (user.photoURL) {
                if (currentPhoto !== user.photoURL) {
                    profileUserBtn.replaceChildren(); // Clear existing
                    const img = document.createElement("img");
                    img.src = user.photoURL;
                    img.alt = "Profile";
                    img.referrerPolicy = "no-referrer"; // Helps with some CDN restrictions
                    Object.assign(img.style, { width: "100%", height: "100%", objectFit: "cover" });

                    // Handle 429 or other load errors
                    img.onerror = () => {
                        console.warn("Profile image load failed, falling back to initials");
                        profileUserBtn.replaceChildren();
                        const avatarDiv = document.createElement("div");
                        avatarDiv.className = "profile-avatar";
                        avatarDiv.innerHTML = `<span style="font-size: 1.2rem; font-weight: bold;">${utils.ESML(getInitials(user.displayName)) || "U"}</span>`;
                        profileUserBtn.appendChild(avatarDiv);
                    };
                    profileUserBtn.appendChild(img);
                }
            } else {
                profileUserBtn.replaceChildren();
                const avatarDiv = document.createElement("div");
                avatarDiv.className = "profile-avatar";
                avatarDiv.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/></svg>`;
                profileUserBtn.appendChild(avatarDiv);
            }
        }

        await recordUserHistory(user);
        await checkAndShowRoleSelection(user);
    } else {
        // UI Switch
        if (unauthContainer) unauthContainer.style.display = "block";
        if (authContainer) authContainer.style.display = "none";
        sessionStorage.setItem("auth-last-state", "out");
    }

    
    if (authOverlay && user && user.emailVerified) {
        authOverlay.style.display = "none";
    }

    // Set flag for other modules to know auth is initialized
    window.fbAuthReady = true;

    // [Centralized Admin & Premium UI Management]
    const adminUI = {
        elements: [
            "AdminSettingsSection",
            "BoardBtnWrite",
            "BoardBtnEmail",
            "TelemetryPanel"
        ],
        drawers: []
    };

    const premiumUI = {
        elements: [
            "MapBtnAnalytics",
            "AerscreenToggle",
            "MapPostBtnAerscreen",
            "MapPostBtnEED" // The EED diagnosis button in the map popup is controlled in layers-tooltip.js
        ],
        drawers: [
            { id: "AnalyticsModalOverlay", close: (el) => el.style.display = "none" },
            { id: "AerscreenDrawer", close: (el) => el.classList.remove("open") },
            { id: "EvidenceCard", close: (el) => el.close() },
            { id: "EvidenceWorkspace", close: (el) => el.close() }
        ]
    };
    
    const setElementDisplay = (el, show) => {
        if (!el) return;
        if (!show) {
            el.style.display = "none";
            return;
        }
        if (
            el.classList.contains("map-btn-control") ||
            el.classList.contains("accordion-toggle") ||
            el.id === "TelemetryPanel"
        ) {
            el.style.display = "flex";
        } else {
            el.style.display = "block";
        }
    };

    if (user && user.emailVerified) {
        try {
            const snap = await getDoc(doc(db, "smokelyze_users", user.uid));
            const role = snap.exists() ? snap.data().role : "";
            const isAdmin = role === "admin";
            const isPremium = role === "premium";
            const isPaidOrAdmin = isAdmin || isPremium;

            // 1. Persist states
            sessionStorage.setItem("smokelyze_is_admin", isAdmin);
            sessionStorage.setItem("smokelyze_is_premium", isPremium);

            // 2. Control Admin UI visibility
            adminUI.elements.forEach(id => {
                const el = document.getElementById(id);
                setElementDisplay(el, isAdmin);
            });

            // 3. Control Premium UI visibility
            premiumUI.elements.forEach(id => {
                const el = document.getElementById(id);
                setElementDisplay(el, isPaidOrAdmin);
            });

            // 4. Auto-close drawers if unauthorized
            if (!isAdmin) {
                adminUI.drawers.forEach(d => {
                    const el = document.getElementById(d.id);
                    if (el) d.close(el);
                });
            }
            if (!isPaidOrAdmin) {
                premiumUI.drawers.forEach(d => {
                    const el = document.getElementById(d.id);
                    if (el) d.close(el);
                });
            }

            // 5. Dispatch global event
            document.dispatchEvent(new CustomEvent("smokelyzeAuthChanged", {
                detail: { user, isAdmin, isPremium }
            }));
        } catch (e) {
            console.warn("Centralized Admin Check failed:", e);
        }
    } else {
    
        sessionStorage.setItem("smokelyze_is_admin", "false");
        sessionStorage.setItem("smokelyze_is_premium", "false");
        
        adminUI.elements.forEach(id => {
            const el = document.getElementById(id);
            setElementDisplay(el, false);
        });
        adminUI.drawers.forEach(d => {
            const el = document.getElementById(d.id);
            if (el) d.close(el);
        });
        
        premiumUI.elements.forEach(id => {
            const el = document.getElementById(id);
            setElementDisplay(el, false);
        });
        premiumUI.drawers.forEach(d => {
            const el = document.getElementById(d.id);
            if (el) d.close(el);
        });

        document.dispatchEvent(new CustomEvent("smokelyzeAuthChanged", { detail: { user: null, isAdmin: false } }));
    }
});

function getInitials(name) {
    if (!name) return "";
    const parts = name.trim().split(" ").filter(function (p) {
        return p.length > 0;
    });

    if (parts.length === 1) {
        return parts[0].substring(0, 3).toUpperCase();
    }
    let initial = "";
    for (let i = 0; i < parts.length; i++) {
        initial += parts[i][0];
    }
    return initial.toUpperCase().substring(0, 5);
}

// Lets a friend who already knows this email find the member (group add). Other details stay private in smokelyze_users.
async function saveEmailLookup(user, nickname) {
    if (!user.email) return;
    try {
        await setDoc(doc(db, "smokelyze_user_by_email", user.email.toLowerCase()), { uid: user.uid, nickname: nickname || "" });
    } catch (e) {
        console.warn("Email lookup save failed (non-critical):", e.message);
    }
}

async function recordUserHistory(user) {
    try {
        const userRef = doc(db, "smokelyze_users", user.uid);

        // 1. 기존 유저 정보 조회 (닉네임 존재 여부 확인)
        const userSnap = await getDoc(userRef);
        let currentNickname = "";

        if (userSnap.exists()) {
            currentNickname = userSnap.data().nickname;
        }

        // 2. 닉네임이 없으면 이니셜로 생성
        if (!currentNickname) {
            currentNickname = getInitials(user.displayName) || (user.email ? user.email.split("@")[0].substring(0, 8).toUpperCase() : "USER");
        }

        // 3. 데이터 저장
        await setDoc(userRef, {
            displayName: user.displayName || (user.email ? user.email.split("@")[0] : "User"),
            email: user.email,
            photoURL: user.photoURL || null,
            nickname: currentNickname,
            lastLogin: serverTimestamp(),
            // Auth의 메타데이터에서 실제 가입 시간을 가져와 DB에 보관 (없을 때만 저장)
            ...(!userSnap.exists() ? { createdAt: user.metadata.creationTime || new Date().toISOString() } : {})
        }, { merge: true });
        await saveEmailLookup(user, currentNickname);

        // Login logging is now handled by Firebase Analytics (BigQuery export enabled, as of 2026-03-04)
        // const logKey = `logged_${user.uid}_${new Date().toISOString().split("T")[0]}`;
        // if (!sessionStorage.getItem(logKey)) {
        //     await addDoc(collection(db, "smokelyze_login_logs"), {
        //         uid: user.uid,
        //         email: user.email,
        //         loginAt: serverTimestamp(),
        //         userAgent: navigator.userAgent
        //     });
        //     sessionStorage.setItem(logKey, "true");
        // }
        
    } catch (error) {
        console.error("Sync Error:", error);
    }
}

export async function doLogin() {
    try {
        // 즉시 팝업 호출 (앞에 await가 있으면 아이폰에서 차단됨)
        // await setPersistence(auth, browserLocalPersistence);
        // setPersistence, browserLocalPersistence를 fb-init.js에서 직접접호출..
        await signInWithPopup(auth, googleProvider);
    } catch (error) {
        console.error("Login Error:", error);
        if (error.code !== "auth/popup-closed-by-user" && error.code !== "auth/cancelled-popup-request") {
            alert("Login failed: " + error.message);
        }
    }
}

/**
 * Update button UI based on Firebase auth status
 * @param {HTMLElement|string} btn - Button element or its ID
 * @param {Object|null} user - Firebase user object
 * @param {string} baseText - The text to show when logged in
 */
export function updateAuthButton(btn, user, baseText) {
    const el = typeof btn === "string" ? document.getElementById(btn) : btn;
    if (!el) return;

    if (user) {
        el.classList.remove("disabled-auth");
        el.textContent = baseText;
        el.title = "";
    } else {
        el.classList.add("disabled-auth");
        el.textContent = `${baseText}`;
        el.title = `Please login to ${baseText.toLowerCase()}`;
    }
}

if (navAuthBtn) navAuthBtn.addEventListener("click", () => {
    utils.showAuthOverlay();
});

window.addEventListener("click", () => {
    if (profileDrop) profileDrop.classList.remove("show");
});

if (profileLogoutBtn) {
    profileLogoutBtn.addEventListener("click", async () => {
        if (confirm("Are you sure you want to logout?")) {
            await signOut(auth);
            sessionStorage.removeItem("auth-guest-dismissed");
            sessionStorage.removeItem("role-checked");
            sessionStorage.removeItem("userRole");
            
            // Clear local AI key (Protection for shared devices)
            localStorage.removeItem("smokelyze_gemini_key");
        }
    });
}

// Profiles Modal
if (profileProfileBtn) {
    profileProfileBtn.addEventListener("click", async () => {
        const user = auth.currentUser;
        if (!user) return;

        if (profileModal) profileModal.style.display = "flex";
        if (profileMsg) profileMsg.innerText = "";

        const nameEl = document.getElementById("ProfileName");
        const emailEl = document.getElementById("ProfileEmails");
        if (nameEl) nameEl.value = user.displayName || "";
        if (emailEl) emailEl.value = user.email || "";
        if (profileUidInput) profileUidInput.value = user.uid;

        try {
            const snap = await getDoc(doc(db, "smokelyze_users", user.uid));
            if (snap.exists()) {
                const data = snap.data();
                if (nameEl && data.displayName) {
                    nameEl.value = data.displayName;
                }
                const nickEl = document.getElementById("ProfileNickname");
                const affilEl = document.getElementById("ProfileAffiliation");
                const roleEl = document.getElementById("ProfileRole");
                if (nickEl) nickEl.value = data.nickname || "";
                if (affilEl) affilEl.value = data.affiliation || "";
                if (roleEl) roleEl.value = data.userRole || "";
            }
        } catch (e) { console.error("Fetch Profiles Err:", e); }
    });
}

if (profileCopyUidBtn) {
    profileCopyUidBtn.addEventListener("click", () => {
        const uidVal = profileUidInput?.value;
        if (!uidVal) return;
        navigator.clipboard.writeText(uidVal).then(() => {
            const originalText = profileCopyUidBtn.innerText;
            profileCopyUidBtn.innerText = "Copied!";
            setTimeout(() => { profileCopyUidBtn.innerText = originalText; }, 2000);
        }).catch(err => {
            console.error("Copy failed:", err);
            alert("Copy failed. Please copy manually.");
        });
    });
}

// Settings Modal
export async function openSettingsModal() {
    const user = auth.currentUser;
    if (!user) {
        const authBtn = document.getElementById("HeaderAuthBtn");
        if (authBtn) authBtn.click();
        else if (typeof utils?.showAuthOverlay === "function") utils.showAuthOverlay();
        return;
    }

    if (settingsModal) settingsModal.style.display = "flex";
    
    const aiMsg = document.getElementById("AiMessage");
    if (aiMsg) aiMsg.innerText = "";
    
    try {
        const snap = await getDoc(doc(db, "smokelyze_users", user.uid));
        if (snap.exists()) {
            renderGroupList(snap.data().mygroup || []);
        }
    } catch (e) { console.error("Fetch Settings Err:", e); }
}
window.openSettingsModal = openSettingsModal;

if (profileSettingsBtn) {
    profileSettingsBtn.addEventListener("click", openSettingsModal);
}

if (settingsCloseBtn) settingsCloseBtn.addEventListener("click", () => {
    if (settingsModal) settingsModal.style.display = "none";
});

// --- Group Management ---
const groupListEl = document.getElementById("SettingsGroupList");
const groupInputEl = document.getElementById("SettingsGroupInput");
const groupAddBtn = document.getElementById("SettingsGroupAdd");

function renderGroupList(group) {
    if (!groupListEl) return;
    groupListEl.replaceChildren();
    if (!group || group.length === 0) {
        groupListEl.innerHTML = `<li style="padding: 0.5rem; text-align: center; color: var(--text-main);">No group members yet.</li>`;
        return;
    }
    group.forEach(member => {
        const li = document.createElement("li");
        li.className = "group-member-item";

        const span = document.createElement("span");
        span.textContent = `${member.email} (${member.nickname || "No Nickname"})`;

        const btn = document.createElement("button");
        btn.className = "group-remove-btn ui-btn-close";
        btn.innerHTML = `
            <svg width="20" height="20">
                <use xlink:href="#icon-close" />
            </svg>
        `;
        btn.addEventListener("click", () => removeGroupMember(member));

        li.appendChild(span);
        li.appendChild(btn);
        groupListEl.appendChild(li);
    });
}

// --- [Internal Helper] Sync Access for Group Members ---
async function syncGroupAccess(targetUid, action = "add") {
    const user = auth.currentUser;
    const postsRef = collection(db, "smokelyze_MapPost");

    // 1. My docs (Posts & Replies I authored)
    const qMyDocs = query(postsRef, where("uid", "==", user.uid));
    const myDocsSnap = await getDocs(qMyDocs);

    let batch = writeBatch(db);
    const myPostIds = [];
    let opCount = 0;
    const viewerOp = (action === "add") ? arrayUnion(targetUid) : arrayRemove(targetUid);

    myDocsSnap.forEach((docSnap) => {
        const data = docSnap.data();
        if (data.type === "MapPost") myPostIds.push(docSnap.id);

        if (data.viewers && Array.isArray(data.viewers) && !data.viewers.includes("public")) {
            batch.update(docSnap.ref, { viewers: viewerOp });
            opCount++;
        }
    });

    if (opCount > 0) {
        await batch.commit();
        batch = writeBatch(db);
        opCount = 0;
    }

    // 2. Others replies on my posts
    if (myPostIds.length > 0) {
        for (let i = 0; i < myPostIds.length; i += 30) {
            const chunk = myPostIds.slice(i, i + 30);
            const qReplies = query(postsRef, where("rootId", "in", chunk));
            const repliesSnap = await getDocs(qReplies);

            for (const rSnap of repliesSnap.docs) {
                const rData = rSnap.data();
                if (rData.uid === user.uid) continue; // Handled in Step 1

                if (rData.viewers && Array.isArray(rData.viewers) && !rData.viewers.includes("public")) {
                    try {
                        // Update individually to handle potential permission issues per-document
                        await updateDoc(rSnap.ref, { viewers: viewerOp });
                    } catch (e) {
                        console.warn(`Sync access failed for ${rSnap.id}:`, e.message);
                    }
                }
            }
        }
    }
}

async function addGroupMember() {
    if (!groupInputEl) return;
    const targetEmail = groupInputEl.value.trim().toLowerCase();
    if (!targetEmail) return;
    if (!/^[^\s@/]+@[^\s@/]+$/.test(targetEmail)) {
        alert("Please enter your friend's email address.");
        return;
    }

    const user = auth.currentUser;
    if (!user) return;

    groupAddBtn.disabled = true;
    groupAddBtn.innerText = "...";

    try {
        if (targetEmail === (user.email || "").toLowerCase()) {
            alert("You cannot add yourself.");
            return;
        }

        const userRef = doc(db, "smokelyze_user_by_email", targetEmail);
        const userSnap = await getDoc(userRef);

        if (!userSnap.exists()) {
            alert("No Smokelyze member found with this email: " + targetEmail);
            return;
        }

        const data = userSnap.data();
        const targetUser = { uid: data.uid, nickname: data.nickname || "", email: targetEmail };

        const myRef = doc(db, "smokelyze_users", user.uid);
        const mySnap = await getDoc(myRef);
        if ((mySnap.data()?.mygroup || []).some(m => m.uid === targetUser.uid)) {
            alert("This user is already in your group.");
            return;
        }
        await updateDoc(myRef, { mygroup: arrayUnion(targetUser) });
        
        // 동기화는 부가 작업이므로 실패해도 멤버 추가 자체는 성공으로 처리합니다.
        try {
            await syncGroupAccess(targetUser.uid, "add");
        } catch (syncErr) {
            console.warn("Group access sync partial failure (non-critical):", syncErr.message);
        }

        groupInputEl.value = "";
        const snap = await getDoc(myRef);
        if (snap.exists()) renderGroupList(snap.data().mygroup || []);

    } catch (err) {
        console.error("Add Group Err:", err);
        alert("Failed to add member: " + err.message);
    } finally {
        groupAddBtn.disabled = false;
        groupAddBtn.innerText = "Add";
    }
}

async function removeGroupMember(member) {
    if (!confirm(`Remove ${member.email} from your group?`)) return;

    const user = auth.currentUser;
    if (!user) return;

    try {
        const myRef = doc(db, "smokelyze_users", user.uid);
        await updateDoc(myRef, { mygroup: arrayRemove(member) });

        // 동기화는 부가 작업이므로 실패해도 멤버 제거 자체는 성공으로 처리합니다.
        try {
            await syncGroupAccess(member.uid, "remove");
        } catch (syncErr) {
            console.warn("Group access sync partial failure (non-critical):", syncErr.message);
        }

        const snap = await getDoc(myRef);
        if (snap.exists()) renderGroupList(snap.data().mygroup || []);
    } catch (err) {
        console.error("Remove failed:", err);
        alert("Remove failed: " + err.message);
    }
}

if (groupAddBtn) groupAddBtn.addEventListener("click", addGroupMember);

if (profileCloseBtn) profileCloseBtn.addEventListener("click", () => {
    if (profileModal) profileModal.style.display = "none";
});

if (profileSaveBtn) {
    profileSaveBtn.addEventListener("click", async () => {
        const user = auth.currentUser;
        if (!user) return;
        
        const nameEl = document.getElementById("ProfileName");
        const name = nameEl ? nameEl.value.trim() : "";
        const nickEl = document.getElementById("ProfileNickname");
        const affilEl = document.getElementById("ProfileAffiliation");
        const roleEl = document.getElementById("ProfileRole");
        const nick = nickEl ? nickEl.value.trim() : "";
        const affil = affilEl ? affilEl.value.trim() : "";
        const userRole = roleEl ? roleEl.value : "";

        profileSaveBtn.disabled = true;
        profileSaveBtn.innerText = "Saving...";

        try {
            const updateData = {
                displayName: name,
                nickname: nick,
                affiliation: affil,
                userRole: userRole,
                updatedAt: serverTimestamp()
            };

            await updateDoc(doc(db, "smokelyze_users", user.uid), updateData);
            await saveEmailLookup(user, nick);
            sessionStorage.setItem("userRole", userRole || "");

            if (profileMsg) {
                profileMsg.innerText = "Successfully updated!";
                profileMsg.className = "profile-message success";
            }
            setTimeout(() => { if (profileModal) profileModal.style.display = "none"; }, 1500);
        } catch (e) {
            console.error("Save Err:", e);
            if (profileMsg) {
                profileMsg.innerText = "Error: " + e.message;
                profileMsg.className = "profile-message error";
            }
        } finally {
            profileSaveBtn.disabled = false;
            profileSaveBtn.innerText = "Save Changes";
        }
    });
}

// Auth Overlay Toggles
if (authLoginBtn) authLoginBtn.addEventListener("click", doLogin);
if (authCloseBtn) authCloseBtn.addEventListener("click", () => {
    if (authOverlay) authOverlay.style.display = "none";
    sessionStorage.setItem("auth-guest-dismissed", "true");
});
if (authSkipBtn) authSkipBtn.addEventListener("click", () => {
    if (authOverlay) authOverlay.style.display = "none";
    sessionStorage.setItem("auth-guest-dismissed", "true");
});
if (benefitsToggle && mainView && benefitsView) {
    benefitsToggle.addEventListener("click", () => {
        mainView.style.display = "none";
        benefitsView.style.display = "block";
        if (cardHeaderTitle) cardHeaderTitle.innerText = "Member Benefits";
    });
}
if (backToLoginBtn && mainView && benefitsView) {
    backToLoginBtn.addEventListener("click", () => {
        mainView.style.display = "block";
        benefitsView.style.display = "none";
        if (cardHeaderTitle) cardHeaderTitle.innerText = "Login Required";
    });
}

// --- Role Selection Logic ---
let selectedRole = null;

async function checkAndShowRoleSelection(user) {
    if (!user || !roleOverlay) return;

    // Only show once per session to avoid showing on every page navigation
    if (sessionStorage.getItem("role-checked")) return;
    sessionStorage.setItem("role-checked", "true");

    try {
        const userRef = doc(db, "smokelyze_users", user.uid);
        const snap = await getDoc(userRef);

        let hasAffiliation = false;
        if (snap.exists()) {
            const data = snap.data();
            if (data.userRole) {
                sessionStorage.setItem("userRole", data.userRole);
                return; // Already has role → skip
            }
            if (data.affiliation) {
                hasAffiliation = true;
            }
        }

        // Hide affiliation field if already provided
        if (roleAffInput) {
            const group = roleAffInput.closest(".profile-group");
            if (group) {
                group.style.display = hasAffiliation ? "none" : "";
            }
        }

        // Show modal
        roleOverlay.style.display = "flex";
    } catch (e) {
        console.error("Role check error:", e);
    }
}

// Role option click handlers
if (roleGrid) {
    roleGrid.addEventListener("click", (e) => {
        const btn = e.target.closest(".role-option");
        if (!btn) return;

        // Deselect all
        roleGrid.querySelectorAll(".role-option").forEach(el => el.classList.remove("selected"));

        // Select clicked
        btn.classList.add("selected");
        selectedRole = btn.dataset.role;

        // Enable save button
        if (roleSaveBtn) roleSaveBtn.disabled = false;
    });
}

// Save role
if (roleSaveBtn) {
    roleSaveBtn.addEventListener("click", async () => {
        if (!selectedRole) return;

        const user = auth.currentUser;
        if (!user) return;
        
        let affGroupVisible = true;
        if (roleAffInput) {
            const group = roleAffInput.closest(".profile-group");
            if (group && group.style.display === "none") {
                affGroupVisible = false;
            }
        }

        const aff = roleAffInput ? roleAffInput.value.trim() : "";
        
        roleSaveBtn.disabled = true;
        roleSaveBtn.innerText = "Saving...";

        try {
            const updatePayload = {
                userRole: selectedRole,
                roleSelectedAt: serverTimestamp()
            };
            
            // Only update affiliation if the input was visible and user typed something OR if no affiliation was stored yet. 
            if (affGroupVisible && aff) {
                 updatePayload.affiliation = aff;
            }

            await updateDoc(doc(db, "smokelyze_users", user.uid), updatePayload);
            sessionStorage.setItem("userRole", selectedRole);

            roleOverlay.style.display = "none";
            selectedRole = null;
        } catch (e) {
            console.error("Save role error:", e);
            alert("Failed to save. Please try again.");
        } finally {
            roleSaveBtn.disabled = false;
            roleSaveBtn.innerText = "Continue";
        }
    });
}

// Skip role selection
if (roleSkipBtn) {
    roleSkipBtn.addEventListener("click", () => {
        if (roleOverlay) roleOverlay.style.display = "none";
        selectedRole = null;
    });
}

// Idle Timeout
let idleTimer;
const IDLE_TIMEOUT = 24 * 60 * 60 * 1000;
function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (auth.currentUser) {
        idleTimer = setTimeout(async () => {
            await signOut(auth);
            sessionStorage.removeItem("auth-guest-dismissed");
            sessionStorage.removeItem("role-checked");
            sessionStorage.removeItem("userRole");
            
            // Clear local AI key (Protection for shared devices on auto-logout)
            localStorage.removeItem("smokelyze_gemini_key");
            
            alert("Logged out due to inactivity.");
        }, IDLE_TIMEOUT);
    }
}
["mousemove", "keydown", "mousedown", "touchstart", "scroll"].forEach(e => window.addEventListener(e, resetIdleTimer, true));
resetIdleTimer();

// --- Admin Features ---
const adminExportBtn = document.getElementById("AdminBtnExportUsers");
if (adminExportBtn) {
    adminExportBtn.addEventListener("click", async () => {
        const user = auth.currentUser;
        if (!user) return;

        adminExportBtn.disabled = true;
        const originalText = adminExportBtn.innerText;
        adminExportBtn.innerText = "Fetching Data...";

        try {
            // Check admin status again for security (though rules should also protect this)
            const adminSnap = await getDoc(doc(db, "smokelyze_users", user.uid));
            if (!adminSnap.exists() || adminSnap.data().role !== "admin") {
                alert("Unauthorized access.");
                return;
            }

            const usersSnap = await getDocs(collection(db, "smokelyze_users"));
            const usersData = [];

            usersSnap.forEach(d => {
                const data = d.data();
                
                // Only include requested fields: displayName, email, userRole, affiliation, lastLogin
                const row = {
                    displayName: data.displayName || "NA",
                    email: data.email || "NA",
                    userRole: data.userRole || "NA",
                    affiliation: data.affiliation || "NA",
                    joinDate: data.createdAt || "NA", // 동기화된 가입 날짜 사용
                    lastLogin: "NA"
                };
                
                // 마지막 접속 시간 및 가입 시간 포맷팅
                if (data.lastLogin && typeof data.lastLogin.toDate === "function") {
                    row.lastLogin = data.lastLogin.toDate().toLocaleString();
                }
                // createdAt이 문자열(동기화 스크립트 결과)이거나 Timestamp인 경우 모두 대응
                if (data.createdAt) {
                    const d = (typeof data.createdAt.toDate === "function") ? data.createdAt.toDate() : new Date(data.createdAt);
                    row.joinDate = d.toLocaleString();
                }

                usersData.push(row);
            });

            // columns 매개변수를 전달하여 순서 고정
            const csv = convertToCSV(usersData, ["displayName", "email", "userRole", "affiliation", "joinDate", "lastLogin"]);
            if (csv) {
                const date = new Date().toISOString().split("T")[0];
                downloadFile(`smokelyze_users_${date}.csv`, csv);
            } else {
                alert("No user data found to export.");
            }
        } catch (err) {
            console.error("Export failed:", err);
            alert("Export failed: " + err.message);
        } finally {
            adminExportBtn.disabled = false;
            adminExportBtn.innerText = originalText;
        }
    });
}

// === CHANGED START: Email Authentication Logic ===
const authTabSignIn = document.getElementById("AuthTabSignIn");
const authTabSignUp = document.getElementById("AuthTabSignUp");
const authFormSignIn = document.getElementById("AuthFormSignIn");
const authFormSignUp = document.getElementById("AuthFormSignUp");
const authBtnEmailSignIn = document.getElementById("AuthBtnEmailSignIn");
const authBtnEmailSignUp = document.getElementById("AuthBtnEmailSignUp");
const authEmailSignIn = document.getElementById("AuthEmailSignIn");
const authPasswordSignIn = document.getElementById("AuthPasswordSignIn");
const authEmailSignUp = document.getElementById("AuthEmailSignUp");
const authPasswordSignUp = document.getElementById("AuthPasswordSignUp");
const authPasswordConfirmSignUp = document.getElementById("AuthPasswordConfirmSignUp");
const authEmailMessage = document.getElementById("AuthEmailMessage");

// Forgot Password elements
const authTabsHeader = document.getElementById("AuthTabsHeader");
const authLinkForgotPassword = document.getElementById("AuthLinkForgotPassword");
const authFormForgotPassword = document.getElementById("AuthFormForgotPassword");
const authBtnBackToSignIn = document.getElementById("AuthBtnBackToSignIn");
const authEmailForgotPassword = document.getElementById("AuthEmailForgotPassword");
const authBtnSendResetEmail = document.getElementById("AuthBtnSendResetEmail");

// Caps Lock Warning elements
const authPasswordSignInCaps = document.getElementById("AuthPasswordSignInCaps");
const authPasswordSignUpCaps = document.getElementById("AuthPasswordSignUpCaps");
const authPasswordConfirmSignUpCaps = document.getElementById("AuthPasswordConfirmSignUpCaps");

// Password Criteria elements
const reqLength = document.getElementById("ReqLength");
const reqUpper = document.getElementById("ReqUpper");
const reqLower = document.getElementById("ReqLower");
const reqNum = document.getElementById("ReqNum");
const reqSpec = document.getElementById("ReqSpec");
const passwordMatchFeedback = document.getElementById("PasswordMatchFeedback");

// Tab switching
if (authTabSignIn && authTabSignUp && authFormSignIn && authFormSignUp) {
    authTabSignIn.addEventListener("click", () => {
        authTabSignIn.style.borderBottomColor = "var(--btn-action)";
        authTabSignIn.style.color = "var(--text-strong)";
        authTabSignUp.style.borderBottomColor = "transparent";
        authTabSignUp.style.color = "var(--text-soft)";
        authFormSignIn.style.display = "block";
        authFormSignUp.style.display = "none";
        if (authFormForgotPassword) authFormForgotPassword.style.display = "none";
        if (authTabsHeader) authTabsHeader.style.display = "flex";
        if (authEmailMessage) authEmailMessage.innerText = "";
    });

    authTabSignUp.addEventListener("click", () => {
        authTabSignUp.style.borderBottomColor = "var(--btn-action)";
        authTabSignUp.style.color = "var(--text-strong)";
        authTabSignIn.style.borderBottomColor = "transparent";
        authTabSignIn.style.color = "var(--text-soft)";
        authFormSignIn.style.display = "none";
        authFormSignUp.style.display = "block";
        if (authFormForgotPassword) authFormForgotPassword.style.display = "none";
        if (authTabsHeader) authTabsHeader.style.display = "flex";
        if (authEmailMessage) authEmailMessage.innerText = "";
    });
}

// Forgot Password Navigation
if (authLinkForgotPassword && authFormForgotPassword && authFormSignIn && authTabsHeader) {
    authLinkForgotPassword.addEventListener("click", () => {
        authFormSignIn.style.display = "none";
        authFormSignUp.style.display = "none";
        authFormForgotPassword.style.display = "block";
        authTabsHeader.style.display = "none";
        if (authEmailMessage) authEmailMessage.innerText = "";
        
        // Pre-fill email from sign-in form if present
        if (authEmailSignIn && authEmailForgotPassword) {
            authEmailForgotPassword.value = authEmailSignIn.value;
        }
    });
}

if (authBtnBackToSignIn && authFormForgotPassword && authFormSignIn && authTabsHeader) {
    authBtnBackToSignIn.addEventListener("click", () => {
        authFormForgotPassword.style.display = "none";
        authFormSignIn.style.display = "block";
        authTabsHeader.style.display = "flex";
        if (authEmailMessage) authEmailMessage.innerText = "";
    });
}

function showEmailAuthMessage(msg, isError = true) {
    if (!authEmailMessage) return;
    authEmailMessage.innerText = msg;
    authEmailMessage.className = isError ? "profile-message error" : "profile-message success";
}

// Caps Lock Detector Helper
function setupCapsLockDetector(inputEl, warningEl) {
    if (!inputEl || !warningEl) return;
    const checkCaps = (e) => {
        if (e.getModifierState && e.getModifierState("CapsLock")) {
            warningEl.style.display = "block";
        } else {
            warningEl.style.display = "none";
        }
    };
    inputEl.addEventListener("keyup", checkCaps);
    inputEl.addEventListener("keydown", checkCaps);
    inputEl.addEventListener("focus", checkCaps);
    inputEl.addEventListener("blur", () => {
        warningEl.style.display = "none";
    });
}

// Initialize Caps Lock Detectors
setupCapsLockDetector(authPasswordSignIn, authPasswordSignInCaps);
setupCapsLockDetector(authPasswordSignUp, authPasswordSignUpCaps);
setupCapsLockDetector(authPasswordConfirmSignUp, authPasswordConfirmSignUpCaps);

// Password Criteria Checker
function validatePasswordCriteria(pwd) {
    return {
        hasLength: pwd.length >= 8
    };
}

// Update Password strength UI
function updatePasswordChecklist() {
    if (!authPasswordSignUp) return false;
    const pwd = authPasswordSignUp.value;
    const criteria = validatePasswordCriteria(pwd);

    const updateItem = (el, passed) => {
        if (!el) return;
        const icon = el.querySelector(".req-icon");
        if (passed) {
            el.style.color = "#4caf50";
            if (icon) icon.innerText = "✔️";
        } else {
            el.style.color = "#ff5252";
            if (icon) icon.innerText = "❌";
        }
    };

    updateItem(reqLength, criteria.hasLength);
    updateConfirmMatch();

    return criteria.hasLength;
}

// Update Password Match UI
function updateConfirmMatch() {
    if (!authPasswordSignUp || !authPasswordConfirmSignUp || !passwordMatchFeedback) return false;
    const pwd = authPasswordSignUp.value;
    const confirmPwd = authPasswordConfirmSignUp.value;

    if (!confirmPwd) {
        passwordMatchFeedback.style.display = "none";
        return false;
    }

    passwordMatchFeedback.style.display = "block";
    if (pwd === confirmPwd) {
        passwordMatchFeedback.style.color = "#4caf50";
        passwordMatchFeedback.innerText = "✔️ Passwords match";
        return true;
    } else {
        passwordMatchFeedback.style.color = "#ff5252";
        passwordMatchFeedback.innerText = "❌ Passwords do not match";
        return false;
    }
}

// Real-time listeners
if (authPasswordSignUp) {
    authPasswordSignUp.addEventListener("input", updatePasswordChecklist);
}
if (authPasswordConfirmSignUp) {
    authPasswordConfirmSignUp.addEventListener("input", updateConfirmMatch);
}

// Sign In Action
if (authBtnEmailSignIn) {
    authBtnEmailSignIn.addEventListener("click", async () => {
        const email = authEmailSignIn?.value.trim();
        const password = authPasswordSignIn?.value;

        if (!email || !password) {
            showEmailAuthMessage("Please enter both email and password.");
            return;
        }

        authBtnEmailSignIn.disabled = true;
        authBtnEmailSignIn.innerText = "Signing In...";
        showEmailAuthMessage("");

        try {
            const userCredential = await signInWithEmailAndPassword(auth, email, password);
            const user = userCredential.user;

            if (!user.emailVerified) {
                try {
                    await sendEmailVerification(user);
                    showEmailAuthMessage("Email not verified. Verification link re-sent to your inbox.", true);
                } catch (verifyError) {
                    console.warn("Verification email send skipped or rate-limited:", verifyError);
                    if (verifyError.code === "auth/too-many-requests") {
                        showEmailAuthMessage("Email not verified. A verification link was recently sent. Please check your inbox or try again later.", true);
                    } else {
                        showEmailAuthMessage("Email not verified. Please check your inbox.", true);
                    }
                }
                await signOut(auth);
                authBtnEmailSignIn.disabled = false;
                authBtnEmailSignIn.innerText = "Sign In";
                return;
            }

            // Success will trigger onAuthStateChanged
        } catch (error) {
            console.error("Email sign-in failed:", error);
            let userMsg = "Login failed. Please check your credentials or verification.";
            if (error.code === "auth/user-not-found" || error.code === "auth/wrong-password" || error.code === "auth/invalid-credential") {
                userMsg = "Invalid email or password.";
            } else if (error.code === "auth/invalid-email") {
                userMsg = "Invalid email address format.";
            }
            showEmailAuthMessage(userMsg);
            authBtnEmailSignIn.disabled = false;
            authBtnEmailSignIn.innerText = "Sign In";
        }
    });
}

// Sign Up Action
if (authBtnEmailSignUp) {
    authBtnEmailSignUp.addEventListener("click", async () => {
        const email = authEmailSignUp?.value.trim();
        const password = authPasswordSignUp?.value;
        const confirmPassword = authPasswordConfirmSignUp?.value;

        if (!email || !password || !confirmPassword) {
            showEmailAuthMessage("Please fill in all registration fields.");
            return;
        }

        // Validate strong password criteria
        const isStrong = updatePasswordChecklist();
        if (!isStrong) {
            showEmailAuthMessage("Password must be at least 8 characters long.");
            return;
        }

        // Validate match
        const matches = password === confirmPassword;
        if (!matches) {
            showEmailAuthMessage("Passwords do not match.");
            return;
        }

        authBtnEmailSignUp.disabled = true;
        authBtnEmailSignUp.innerText = "Registering...";
        showEmailAuthMessage("");

        try {
            const userCredential = await createUserWithEmailAndPassword(auth, email, password);
            const user = userCredential.user;

            // Send Verification Email
            await sendEmailVerification(user);
            
            showEmailAuthMessage("Account registered! Check your inbox for the verification email.", false);
            alert("Registration successful! A verification link has been sent to " + email + ". Please verify your email before logging in.");
            
            // Sign out immediately so they must verify first
            await signOut(auth);
            
            // Switch back to Sign In tab
            if (authTabSignIn) authTabSignIn.click();
            if (authEmailSignIn) authEmailSignIn.value = email;
            if (authPasswordSignIn) authPasswordSignIn.value = "";
            
            // Clear Register fields
            if (authEmailSignUp) authEmailSignUp.value = "";
            if (authPasswordSignUp) authPasswordSignUp.value = "";
            if (authPasswordConfirmSignUp) authPasswordConfirmSignUp.value = "";
            updatePasswordChecklist();
        } catch (error) {
            console.error("Email sign-up failed:", error);
            let userMsg = "Registration failed: " + error.message;
            if (error.code === "auth/email-already-in-use") {
                userMsg = "This email is already registered.";
            } else if (error.code === "auth/invalid-email") {
                userMsg = "Invalid email address format.";
            } else if (error.code === "auth/weak-password") {
                userMsg = "Password is too weak. Please choose a stronger password.";
            }
            showEmailAuthMessage(userMsg);
        } finally {
            authBtnEmailSignUp.disabled = false;
            authBtnEmailSignUp.innerText = "Register Account";
        }
    });
}

// Forgot Password - Send Reset Email Action
if (authBtnSendResetEmail) {
    authBtnSendResetEmail.addEventListener("click", async () => {
        const email = authEmailForgotPassword?.value.trim();

        if (!email) {
            showEmailAuthMessage("Please enter your registered email address.");
            return;
        }

        authBtnSendResetEmail.disabled = true;
        authBtnSendResetEmail.innerText = "Sending Link...";
        showEmailAuthMessage("");

        try {
            await sendPasswordResetEmail(auth, email);
            showEmailAuthMessage("Password reset email sent! Check your inbox.", false);
            alert("A password reset link has been successfully sent to " + email + ". Please follow the link in your email to reset your password.");
            
            // Go back to Sign In
            if (authBtnBackToSignIn) authBtnBackToSignIn.click();
            if (authEmailSignIn) authEmailSignIn.value = email;
        } catch (error) {
            console.error("Password reset request failed:", error);
            let userMsg = "Failed to send reset link: " + error.message;
            if (error.code === "auth/user-not-found" || error.code === "auth/invalid-credential") {
                userMsg = "No account found with this email address.";
            } else if (error.code === "auth/invalid-email") {
                userMsg = "Invalid email address format.";
            }
            showEmailAuthMessage(userMsg);
        } finally {
            authBtnSendResetEmail.disabled = false;
            authBtnSendResetEmail.innerText = "Send Reset Link";
        }
    });
}
// === CHANGED END: Email Authentication Logic ===

