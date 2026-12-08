/**
 * Phase D-5.5 — Lighthouse CI（只记基线、不阻断）。
 * 用法（每晚/手动）：
 *   npm run dev & npx lhci autorun
 * 基线写入 .lighthouseci/ 后人工确认，再决定 Phase F 阈值。
 */
module.exports = {
  ci: {
    collect: {
      url: ['http://localhost:5173/organizations', 'http://localhost:5173/account/me'],
      startServerCommand: 'npm run dev',
      startServerReadyPattern: 'Local:',
      numberOfRuns: 1,
      settings: { preset: 'desktop', onlyCategories: ['performance', 'accessibility', 'best-practices'] }
    },
    upload: { target: 'filesystem', outputDir: '.lighthouseci' },
    // 先不设 assert（只记基线）；阈值待基线稳定后在 Phase F 加入。
    assert: { preset: 'lighthouse:no-pdt' }
  }
};
