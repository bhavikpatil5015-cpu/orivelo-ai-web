"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";

const features = [
  { id: "assistant", title: "Think clearly.", name: "Assistant", copy: "Ask questions, explore ideas and work through decisions in the language that feels natural to you.", detail: "Conversation · Multilingual support", href: "/workspace" },
  { id: "agent", title: "Make things happen.", name: "Agent", copy: "Give Orivelo a goal. Follow its plan, review its progress and stay in control when a decision needs your approval.", detail: "Planning · Step-by-step assistance", href: "/workspace" },
  { id: "research", title: "Go beyond the answer.", name: "Research & browser", copy: "Explore information from the web, inspect websites and follow cited sources. Browser actions depend on availability and permission.", detail: "Web research · Browser interactions", href: "/features" },
  { id: "code", title: "Create with confidence.", name: "AI Code Editor", copy: "Work across project files, understand dependencies, review proposed changes and edit code alongside your conversation.", detail: "Projects · CodeGraph · Diff review", href: "/workspace" },
  { id: "automations", title: "Let routine work flow.", name: "Automations", copy: "Set up recurring workflows and monitor their status. Choose what should run automatically and what needs your approval.", detail: "Scheduled workflows · Run history", href: "/workspace" },
] as const;

const links = [
  { label: "Features", href: "/features" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Docs", href: "/docs" },
  { label: "About", href: "/about" },
];

function makeSceneDocument(origin: string) {
  // This document deliberately has an opaque origin and no access to app cookies,
  // navigation, forms or arbitrary network endpoints.
  const base = origin + "/fernhollow/";
  const scripts = [
    ...Array.from({ length: 8 }, (_, i) => "texture-" + String(i).padStart(2, "0") + ".js"),
    ...Array.from({ length: 17 }, (_, i) => "chunk-" + String(i).padStart(2, "0") + ".js"),
    "boot.js", "petals.js",
  ];
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src ' + base + '; style-src \'unsafe-inline\'; img-src data: blob:; connect-src data: blob:; media-src \'none\'; object-src \'none\'; form-action \'none\'; worker-src blob:"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#110d18}#valley,.js-canvas-container,#petals{position:absolute;inset:0;width:100%;height:100%}.js-canvas-container canvas{display:block;width:100%!important;height:100%!important;transform:scaleY(-1)}#petals{pointer-events:none}.lil-gui,#ui,#go{display:none!important}</style></head><body><div id="valley"><div class="js-canvas-container"></div></div><canvas id="petals"></canvas><div id="ui"></div><span id="go"></span>' + scripts.map((src) => '<script defer src="' + base + src + '"></script>').join("") + '</body></html>';
}

function Scene() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [motion, setMotion] = useState(false);
  const [visible, setVisible] = useState(true);
  const [src, setSrc] = useState("");
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const narrow = matchMedia("(max-width: 767px)");
    const update = () => {
      setMotion(!query.matches && !narrow.matches && !(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData);
      setReady(false);
    };
    const initial = requestAnimationFrame(() => { update(); setSrc(makeSceneDocument(location.origin)); });
    query.addEventListener("change", update);
    narrow.addEventListener("change", update);
    const visibility = () => { setVisible(!document.hidden); setReady(false); };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancelAnimationFrame(initial);
      query.removeEventListener("change", update);
      narrow.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  useEffect(() => {
    if (!motion || !visible || failed) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "orivelo-scene-ready") setReady(true);
      if (event.data?.type === "orivelo-scene-failed") { setReady(false); setFailed(true); }
    };
    addEventListener("message", onMessage);
    let last = scrollY, tick = 0;
    const scroll = () => {
      if (tick) return;
      tick = requestAnimationFrame(() => {
        const now = scrollY;
        frame.current?.contentWindow?.postMessage({ type: "orivelo-scene-scroll", dy: now - last }, "*");
        last = now; tick = 0;
      });
    };
    addEventListener("scroll", scroll, { passive: true });
    const timeout = setTimeout(() => { if (frame.current && !frame.current.dataset.ready) setFailed(true); }, 45000);
    return () => {
      clearTimeout(timeout); cancelAnimationFrame(tick);
      removeEventListener("message", onMessage); removeEventListener("scroll", scroll);
    };
  }, [motion, visible, failed]);
  return <>
    <div className="fh-scene" aria-hidden="true">
      <div className="fh-atmosphere" />
      {motion && visible && !failed && src && <iframe ref={frame} data-ready={ready ? "true" : undefined} className={ready ? "fh-frame is-ready" : "fh-frame"} title="Decorative cinematic landscape" tabIndex={-1} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={src} />}
      <div className="fh-shade" />
    </div>
    <button className="fh-motion" type="button" aria-pressed={motion && !failed} onClick={() => { setReady(false); setFailed(false); setMotion((old) => failed || !old); }}>
      {motion && !failed ? "Pause motion" : "Enable 3D motion"}
    </button>
  </>;
}

export function FernhollowExperience() {
  return (
    <div className="fh-shell">
      <Scene />
      <a className="fh-skip" href="#main">Skip to content</a>
      <header className="fh-header">
        <Link href="/" className="fh-brand">Orivelo<span> AI</span></Link>
        <nav className="fh-desktop-nav" aria-label="Main navigation">
          {links.map((link) => <Link key={link.href} href={link.href}>{link.label}</Link>)}
        </nav>
        <div className="fh-header-actions">
          <Link href="/auth" className="fh-login">Log in</Link>
          <Link href="/workspace" className="fh-pill">Open workspace <span aria-hidden="true">↗</span></Link>
          <details className="fh-mobile-nav">
            <summary aria-label="Navigation menu">Menu</summary>
            <nav aria-label="Mobile navigation">
              {links.map((link) => <Link key={link.href} href={link.href}>{link.label}</Link>)}
              <Link href="/auth">Log in</Link>
            </nav>
          </details>
        </div>
      </header>
      <main id="main" className="fh-main">
        <section className="fh-hero" aria-labelledby="fh-title">
          <div className="fh-hero-content">
            <p className="fh-kicker">Your space to think, create and build</p>
            <h1 id="fh-title">Intelligence<br />in motion.</h1>
            <p className="fh-lead">One AI workspace for curious minds, ambitious ideas and the work that comes next.</p>
            <div className="fh-hero-actions"><Link className="fh-pill" href="/workspace">Start building <span aria-hidden="true">↗</span></Link><Link className="fh-outline" href="/auth?mode=register">Create account</Link></div>
          </div>
          <a className="fh-scroll" href="#possibilities" aria-label="Explore Orivelo"><span aria-hidden="true">↓</span></a>
        </section>
        <section className="fh-intro" id="possibilities">
          <p className="fh-kicker">The workspace</p>
          <h2>Ideas deserve<br />room to grow.</h2>
          <p>Move from a simple question to a real project without losing your train of thought. Explore the tools built into Orivelo.</p>
        </section>
        <div className="fh-chapters">
          {features.map((feature, index) => (
            <section className="fh-chapter" key={feature.id} id={feature.id} aria-labelledby={"fh-" + feature.id}>
              <div className="fh-chapter-content">
                <p className="fh-kicker">{feature.name}</p>
                <h2 id={"fh-" + feature.id}>{feature.title}</h2>
                <p className="fh-copy">{feature.copy}</p>
                <p className="fh-detail">{feature.detail}</p>
                <Link className="fh-text-link" href={feature.href}>Explore {feature.name} <span aria-hidden="true">↗</span></Link>
              </div>
              <div className={"fh-chapter-visual fh-visual-" + index} aria-hidden="true"><span /><span /><span /></div>
            </section>
          ))}
        </div>
        <section className="fh-final">
          <p className="fh-kicker">Orivelo AI</p>
          <h2>Bring your next<br />idea to life.</h2>
          <p>Start a conversation, follow a question or open a coding project. Your next step is yours.</p>
          <Link className="fh-pill" href="/workspace">Open your workspace <span aria-hidden="true">↗</span></Link>
        </section>
      </main>
      <footer className="fh-footer">
        <div className="fh-footer-brand"><Link href="/" className="fh-brand">Orivelo AI</Link><p>Intelligence in motion.</p></div>
        <nav aria-label="Product">
          <Link href="/features">Features</Link><Link href="/how-it-works">How it works</Link><Link href="/docs">Documentation</Link><Link href="/roadmap">Roadmap</Link>
        </nav>
        <nav aria-label="Company and legal">
          <Link href="/about">About</Link><Link href="/faq">FAQ</Link><Link href="/privacy">Privacy</Link><Link href="/terms">Terms</Link><Link href="/security">Security</Link>
        </nav>
        <p className="fh-copyright">© Orivelo AI</p>
      </footer>
    </div>
  );
}
