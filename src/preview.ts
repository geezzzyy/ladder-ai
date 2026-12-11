import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, sep } from "node:path";
import { isSecretFile } from "./workspace.js";

/**
 * Serves a project's pages so they can be seen working.
 *
 * The pages were written by a model, so they are treated as hostile. Every
 * response carries a "sandbox" policy without same-origin, which gives the
 * page an identity of its own: it has no access to Ladder's pages, cookies
 * or storage, even though it comes from the same address. It may only load
 * things from its own folder, so it cannot send anything anywhere either.
 * That identity also cannot carry a session cookie, so the caller must put
 * an unguessable token in the address instead.
 */
export interface PreviewSource {
  /** The project as it is now. */
  root: string;
  /** A proposed change laid over it: its changed files, and the ones it removes. */
  proposal?: { dir: string; deleted: string[] };
}

/** Only what a web page is made of. Source code and data files a page has no use for are not served. */
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  json: "application/json", webmanifest: "application/manifest+json", txt: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", xml: "application/xml",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf", wasm: "application/wasm",
};

/** Whether a file at this path inside a project is one a visitor's browser may be given. */
export function servable(rel: string): boolean {
  const parts = rel.split("/");
  // Hidden files cover .env, .git and .., all at once.
  if (parts.some((p) => p.length === 0 || p.startsWith(".") || p === "node_modules") || isSecretFile(rel)) return false;
  return TYPES[extname(rel).slice(1).toLowerCase()] !== undefined;
}

/** The real file inside `base`, or undefined if it is missing or a link leads out of `base`. */
function within(base: string, rel: string): string | undefined {
  try {
    const root = realpathSync(base);
    const file = realpathSync(join(root, rel));
    return file === root || file.startsWith(root + sep) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** Finds the file an address names. Undefined means "not found", whatever the reason. */
export function resolvePreview(source: PreviewSource, urlPath: string): string | undefined {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (/[\0\\]/.test(rel)) return undefined;
  const parts = rel.split("/").filter((p) => p.length > 0);
  // Hidden files cover .env, .git and .., all at once.
  if (parts.some((p) => p.startsWith(".") || p === "node_modules")) return undefined;

  const find = (p: string): string | undefined => {
    if (isSecretFile(p)) return undefined;
    if (source.proposal) {
      if (source.proposal.deleted.includes(p)) return undefined;
      const changed = within(source.proposal.dir, p);
      if (changed !== undefined && statSync(changed).isFile()) return changed;
    }
    const file = within(source.root, p);
    return file !== undefined && statSync(file).isFile() ? file : undefined;
  };

  const path = parts.join("/");
  const file = (path.length > 0 && !rel.endsWith("/") ? find(path) : undefined) ?? find([...parts, "index.html"].join("/"));
  return file !== undefined && TYPES[extname(file).slice(1).toLowerCase()] !== undefined ? file : undefined;
}

/**
 * A page with an identity of its own is refused localStorage, which would
 * break the to-do list that is most people's first app. This stands in for
 * it, kept in window.name so it survives a reload, and tells Ladder about
 * errors so they can be shown beside the preview.
 */
const SHIM = `<script>(function(){
var tag="ladder-preview:",all={};
try{if(window.name.indexOf(tag)===0)all=JSON.parse(window.name.slice(tag.length))}catch(e){}
function store(slot){
  var d=Object.assign(Object.create(null),all[slot]);all[slot]=d;
  function keep(){try{window.name=tag+JSON.stringify(all)}catch(e){}}
  var api={getItem:function(k){k=String(k);return k in d?d[k]:null},setItem:function(k,v){d[String(k)]=String(v);keep()},removeItem:function(k){delete d[String(k)];keep()},clear:function(){for(var k in d)delete d[k];keep()},key:function(i){var k=Object.keys(d)[i];return k===undefined?null:k}};
  return new Proxy(api,{
    get:function(t,k){return k==="length"?Object.keys(d).length:k in t?t[k]:typeof k==="string"?d[k]:undefined},
    set:function(t,k,v){api.setItem(k,v);return true},
    deleteProperty:function(t,k){api.removeItem(k);return true},
    has:function(t,k){return k in t||k in d},
    ownKeys:function(){return Object.keys(d)},
    getOwnPropertyDescriptor:function(t,k){return k in d?{value:d[k],enumerable:true,configurable:true,writable:true}:undefined}
  });
}
["localStorage","sessionStorage"].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:store(n),configurable:true})}catch(e2){}}});
function tell(m){try{parent.postMessage({ladderPreview:"error",message:String(m).slice(0,300)},"*")}catch(e){}}
addEventListener("error",function(e){if(e.message)tell(e.message+(e.filename?" ("+e.filename.split("/").pop()+", line "+e.lineno+")":""))});
addEventListener("unhandledrejection",function(e){tell(e.reason&&e.reason.message||e.reason)});
})();</script>`;

/** Puts the stand-in first in the page, after the doctype: before it would switch the browser to its legacy layout. */
export function withShim(html: string): string {
  const at = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const end = at ? at.index + at[0].length : 0;
  // Without this a browser hides what went wrong in the page's own scripts ("Script error."), because the page's
  // identity makes them another site's. Skipped for an absurd number of scripts, which would be slow to go through.
  const scripts = html.match(/<script\b/gi)?.length ?? 0;
  const rest = scripts > 500 ? html.slice(end) : html.slice(end).replace(/<script\b(?=[^>]*\ssrc\s*=)(?![^>]*\scrossorigin)/gi, "<script crossorigin");
  return html.slice(0, end) + SHIM + rest;
}

/**
 * Answers one request for a preview page. `base` is the full address the
 * preview lives under, ending in "/", built from a host name the caller has
 * already checked; `appOrigin` may show it in a frame.
 */
export function sendPreview(req: IncomingMessage, res: ServerResponse, source: PreviewSource, urlPath: string, base: string, appOrigin: string): void {
  const policy = [
    "sandbox allow-scripts allow-forms allow-modals",
    `default-src ${base} data: blob:`,
    `script-src ${base} 'unsafe-inline' 'unsafe-eval' blob:`,
    `style-src ${base} 'unsafe-inline'`,
    `connect-src ${base} data: blob:`,
    `form-action ${base}`,
    `base-uri ${base}`,
    `frame-ancestors ${appOrigin}`,
  ].join("; ");
  const headers: Record<string, string> = {
    "Content-Security-Policy": policy,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    // The page's own identity makes even its own files "another site"; without this its modules, fonts and data would not load.
    "Access-Control-Allow-Origin": "*",
  };
  const missing = (): void => {
    res.writeHead(404, { ...headers, "Content-Type": "text/html; charset=utf-8" });
    res.end("<!DOCTYPE html><meta name=viewport content='width=device-width'><p style='font:16px system-ui;padding:16px'>There is no page here yet.</p>");
  };
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, headers); res.end(); return; }
  const file = resolvePreview(source, urlPath);
  if (file === undefined) { missing(); return; }
  sendFile(req, res, file, headers, withShim, missing);
}

/** Sends one file found by resolvePreview. A page is passed through `page` first; anything else goes out as it is. */
export function sendFile(req: IncomingMessage, res: ServerResponse, file: string, headers: Record<string, string>, page: (html: string) => string, missing: () => void): void {
  if (!existsSync(file)) { missing(); return; }
  const type = TYPES[extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";
  if (type.startsWith("text/html")) {
    res.writeHead(200, { ...headers, "Content-Type": type });
    res.end(req.method === "HEAD" ? "" : page(readFileSync(file, "utf8")));
    return;
  }
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    missing();
    return;
  }
  res.writeHead(200, { ...headers, "Content-Type": type, "Content-Length": String(fstatSync(fd).size) });
  if (req.method === "HEAD") { closeSync(fd); res.end(); return; }
  createReadStream(file, { fd }).on("error", () => res.destroy()).pipe(res);
}
