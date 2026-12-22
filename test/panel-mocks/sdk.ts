// 面板冒烟测试用的最小 @openchamber/sdk 替身：
// connectHost 不连宿主 iframe，而是用 Node 的 fetch 直接请求真实 service。
export function connectHost() {
  const w = globalThis as any;
  return {
    onReady(cb: (ctx: any) => void) {
      w.__panelReadyCb = cb;
      setTimeout(() => {
        try { cb(w.__PANEL_CTX__); } catch (e) { w.__panelErrors.push(String((e as any)?.stack ?? e)); }
      }, 0);
    },
    async serviceRequest(req: any) {
      const res = await w.__nodeFetch(w.__SERVICE_BASE__ + req.path, {
        method: req.method || "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${w.__SERVICE_TOKEN__}` },
        body: req.method === "GET" ? undefined : req.body,
      });
      return { status: res.status, body: await res.text() };
    },
    async toast() {},
  };
}
