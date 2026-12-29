import json,os
root='/data/workspace/deploy/warp-yaml'
src=open(os.path.join(root,'_worker.js'),encoding='utf-8').read()
assets={}
for dp,_,fs in os.walk(os.path.join(root,'admin')):
    for f in fs:
        p=os.path.join(dp,f); rel=os.path.relpath(p,os.path.join(root,'admin')).replace(os.sep,'/')
        try:
            assets[rel]=open(p,encoding='utf-8').read()
        except UnicodeDecodeError:
            import base64
            assets[rel]='__B64__'+base64.b64encode(open(p,'rb').read()).decode()
print('assets',len(assets),sum(len(v) for v in assets.values()))
blob=json.dumps(assets,ensure_ascii=True,separators=(',',':'))
anchor='const DEFAULT_RAW_BASE =\n    "https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin";'
assert anchor in src
src=src.replace(anchor,anchor+'\n\nconst EMBEDDED_ADMIN = '+blob+';\n',1)

anchor2='''function rawBase(env) {
    const v = env && typeof env.ADMIN_RAW_BASE === "string" ? env.ADMIN_RAW_BASE.trim() : "";
    return (v || DEFAULT_RAW_BASE).replace(/\\/+$/, "");
}'''
assert anchor2 in src
helper='''function rawBase(env) {
    const v = env && typeof env.ADMIN_RAW_BASE === "string" ? env.ADMIN_RAW_BASE.trim() : "";
    return (v || DEFAULT_RAW_BASE).replace(/\\/+$/, "");
}

function embeddedText(file) {
    const v = Object.prototype.hasOwnProperty.call(EMBEDDED_ADMIN, file) ? EMBEDDED_ADMIN[file] : null;
    if (typeof v !== "string") return null;
    if (v.startsWith("__B64__")) {
        try {
            const bin = atob(v.slice(7));
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return bytes;
        } catch { return null; }
    }
    return v;
}'''
src=src.replace(anchor2,helper,1)

old='''async function serveAdminAsset(env, url) {
    const base = rawBase(env);
    let file = url.pathname.slice("/admin/".length);
    if (file === "" || file.endsWith("/")) file += "index.html";
    if (file.includes("..")) return text("路径非法", 403);

    let upstream;'''
new='''async function serveAdminAsset(env, url) {
    let file = url.pathname.slice("/admin/".length);
    if (file === "" || file.endsWith("/")) file += "index.html";
    if (file.includes("..")) return text("路径非法", 403);

    const embedded = embeddedText(file);
    if (embedded !== null) {
        const ext = file.split(".").pop().toLowerCase();
        const headers = new Headers();
        headers.set("content-type", MIME[ext] || "application/octet-stream");
        headers.set("cache-control", "public, max-age=300, must-revalidate");
        return new Response(embedded, { status: 200, headers });
    }

    const base = rawBase(env);
    let upstream;'''
assert old in src
src=src.replace(old,new,1)

old_login='''                const base = rawBase(env);
                // 登录页本身一律 no-store（与内置回退页一致）：该 URL 的响应取决于请求方的会话状态，
                // 一旦被浏览器缓存，60 秒内会绕过上面的 Cookie 校验，又看到登录页。
                try {'''
new_login='''                const embeddedLogin = embeddedText("login.html");
                if (embeddedLogin !== null) {
                    return new Response(method === "HEAD" ? null : embeddedLogin, {
                        status: 200,
                        headers: HTML_HEADERS,
                    });
                }
                const base = rawBase(env);
                // 登录页本身一律 no-store（与内置回退页一致）：该 URL 的响应取决于请求方的会话状态，
                // 一旦被浏览器缓存，60 秒内会绕过上面的 Cookie 校验，又看到登录页。
                try {'''
assert old_login in src
src=src.replace(old_login,new_login,1)

old_ips='''async function fetchRemoteEndpoints(env, ua = "") {
    const headers = /** @type {Record<string, string>} */ ({});'''
new_ips='''async function fetchRemoteEndpoints(env, ua = "") {
    const embeddedIps = embeddedText(IPS_JSON_FILE);
    if (embeddedIps !== null) {
        try { return pickRemoteEndpoints(JSON.parse(embeddedIps)); } catch { /* fall through to remote */ }
    }
    const headers = /** @type {Record<string, string>} */ ({});'''
assert old_ips in src
src=src.replace(old_ips,new_ips,1)

open(os.path.join(root,'_worker.selfcontained.js'),'w',encoding='utf-8').write(src)
print('written',len(src))
