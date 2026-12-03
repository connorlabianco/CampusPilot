// A plain tab that asks Chrome for one site permission. Used when Chrome's permission box can't be answered from the
// side panel: the same question, asked from a normal page.
const q = new URLSearchParams(location.search);
const origins = (q.get("origins") || "").split(",").filter((o) => /^https:\/\/[\w.*-]+\/\*$/.test(o));
const name = (q.get("name") || "this site").replace(/[<>]/g, "").slice(0, 40);
const $ = (s) => document.querySelector(s);
$("#title").textContent = `Let CampusPilot read ${name}`;
$("#what").textContent = `Press Allow, then choose Allow in the box Chrome shows. CampusPilot only reads your own ${name} pages, with the login you already have.`;
const done = () => { $("#go").hidden = true; $("#note").textContent = "Done. You can close this tab; CampusPilot is already catching up."; setTimeout(() => window.close(), 2500); };
if (!origins.length) { $("#go").hidden = true; $("#note").textContent = "Nothing to allow here. You can close this tab."; }
else chrome.permissions.contains({ origins }).then((has) => has && done()).catch(() => {});
$("#go").onclick = async () => {
  try { if (await chrome.permissions.request({ origins })) done(); else $("#note").textContent = "Chrome didn't allow it. Press Allow to try again."; }
  catch (e) { $("#note").textContent = `Chrome couldn't ask: ${e?.message || e}`; }
};
