/* global document, window */
/**
 * Temporary F0 shell. It checks the real bridge on load and shows only a safe
 * startup error when opening the ledger fails. Task 3 replaces this shell.
 */
async function showStartupStatus() {
  const status = document.querySelector('[role="status"]');
  try {
    const result = await window.workbench.listProjects();
    status.textContent = result.ok ? "" : result.error.message;
  } catch {
    status.textContent = "无法连接本地工作台。请完整重启应用。";
  }
}

void showStartupStatus();
