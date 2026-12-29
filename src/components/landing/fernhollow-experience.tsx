"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { MotionConfig, motion, useScroll, useSpring, useTransform } from "framer-motion";
import { MagneticButton } from "@/components/landing/magnetic-button";

interface ChapterItem {
  id: string;
  index: string;
  kicker: string;
  title: string;
  copy: string;
  capabilities: readonly string[];
  routeLabel: string;
  href: string;
  archVariant: string;
}

const PILLARS = [
  { label: "AI Code Editor", detail: "Multi-file editing · CodeGraph · Diff review", href: "#code" },
  { label: "Debugging & Planning", detail: "Root-cause tracing · Stepwise patches", href: "#agent" },
  { label: "Backend Engineering", detail: "APIs · SQL schemas · Secure workflows", href: "#assistant" },
] as const;

const CHAPTERS: readonly ChapterItem[] = [
  {
    id: "code",
    index: "01",
    kicker: "AI Code Editor",
    title: "Build across the whole codebase.",
    copy: "Open multi-file projects, index dependencies with CodeGraph, review atomic diffs, and edit code beside your conversation with checkpoint recovery.",
    capabilities: ["CodeMirror 6", "Incremental CodeGraph", "Atomic Diff Review", "Checkpoints"],
    routeLabel: "Open Code Editor",
    href: "/workspace",
    archVariant: "fh-arch-0",
  },
  {
    id: "agent",
    index: "02",
    kicker: "Agent & Debugging",
    title: "Trace deeper. Ship with control.",
    copy: "Give Orivelo a concrete engineering goal. It decomposes work into ordered steps, diagnoses root causes across files, and waits for your approval before applying changes.",
    capabilities: ["Sequential Planning", "Root-Cause Debugging", "Approval Gates", "Verified Steps"],
    routeLabel: "Launch Agent",
    href: "/workspace",
    archVariant: "fh-arch-1",
  },
  {
    id: "assistant",
    index: "03",
    kicker: "Assistant",
    title: "Think clearly through every system.",
    copy: "Design backend APIs, refine SQL schemas, reason through edge cases, and collaborate in the language that feels most natural with live streaming responses.",
    capabilities: ["Backend Architecture", "Streaming Markdown", "Multilingual Support", "Thread Context"],
    routeLabel: "Start a Conversation",
    href: "/workspace",
    archVariant: "fh-arch-2",
  },
  {
    id: "research",
    index: "04",
    kicker: "Research & Browser",
    title: "Verify facts beyond the prompt.",
    copy: "Ground technical decisions with read-only web search and cited sources. Optional browser sessions inspect live pages where server configuration and permissions allow.",
    capabilities: ["Read-Only Web Search", "Cited Sources", "Live Page Inspection", "Permission-Gated"],
    routeLabel: "Explore Capabilities",
    href: "/features",
    archVariant: "fh-arch-3",
  },
  {
    id: "automations",
    index: "05",
    kicker: "Automations",
    title: "Let repeatable engineering flow.",
    copy: "Schedule recurring workflows, configure webhook triggers, and inspect full run history — keeping full visibility over what runs automatically and what requires review.",
    capabilities: ["Scheduled Workflows", "Webhook Dispatch", "Run History", "Approval Controls"],
    routeLabel: "Manage Automations",
    href: "/workspace",
    archVariant: "fh-arch-4",
  },
];

const NAV_LINKS = [
  { label: "Features", href: "/features" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Docs", href: "/docs" },
  { label: "About", href: "/about" },
] as const;

function makeSceneDocument(origin: string) {
  // Opaque-origin sandbox: no access to app cookies, navigation, forms, or arbitrary network hosts.
  const base = origin + "/fernhollow/";
  const scripts = [
    ...Array.from({ length: 8 }, (_, i) => "texture-" + String(i).padStart(2, "0") + ".js"),
    ...Array.from({ length: 17 }, (_, i) => "chunk-" + String(i).padStart(2, "0") + ".js"),
    "boot.js",
    "petals.js",
  ];
  return (
    '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src ' +
    base +
    "; style-src 'unsafe-inline'; img-src data: blob:; connect-src data: blob:; media-src 'none'; object-src 'none'; form-action 'none'; worker-src blob:\">" +
    "<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#110d18}#valley,.js-canvas-container,#petals{position:absolute;inset:0;width:100%;height:100%}.js-canvas-container canvas{display:block;width:100%!important;height:100%!important;transform:scaleY(-1)}#petals{pointer-events:none}.lil-gui,#ui,#go{display:none!important}</style></head>" +
    '<body><div id="valley"><div class="js-canvas-container"></div></div><canvas id="petals"></canvas><div id="ui"></div><span id="go"></span>' +
    scripts.map((src) => '<script defer src="' + base + src + '"></script>').join("") +
    "</body></html>"
  );
}

interface SceneProps {
  gustActive: boolean;
}

function Scene({ gustActive }: SceneProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const readyRef = useRef(false);
  const [motionEnabled, setMotionEnabled] = useState(false);
  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const [src, setSrc] = useState("");
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const narrow = matchMedia("(max-width: 767px)");
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;

    const evaluateDefault = () => {
      if (userOverride !== null) return;
      const shouldRun = !query.matches && !narrow.matches && !conn?.saveData;
      setMotionEnabled(shouldRun);
      if (shouldRun && !src) {
        setSrc(makeSceneDocument(location.origin));
      }
    };

    const raf = requestAnimationFrame(evaluateDefault);
    query.addEventListener("change", evaluateDefault);
    narrow.addEventListener("change", evaluateDefault);

    return () => {
      cancelAnimationFrame(raf);
      query.removeEventListener("change", evaluateDefault);
      narrow.removeEventListener("change", evaluateDefault);
    };
  }, [userOverride, src]);

  // Pause/resume WebGL & petals smoothly on tab visibility change without tearing down textures.
  useEffect(() => {
    const onVisibility = () => {
      const win = frame.current?.contentWindow;
      if (!win) return;
      if (document.hidden || !motionEnabled) {
        win.postMessage({ type: "orivelo-scene-pause" }, "*");
      } else if (readyRef.current) {
        win.postMessage({ type: "orivelo-scene-resume" }, "*");
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [motionEnabled]);

  // Forward petal gust state on hero scroll/CTA hover.
  useEffect(() => {
    if (!readyRef.current || !motionEnabled) return;
    frame.current?.contentWindow?.postMessage({ type: "orivelo-scene-gust", active: gustActive }, "*");
  }, [gustActive, motionEnabled]);

  // Listen to scene readiness/errors and synchronize scroll + fine pointer parallax.
  useEffect(() => {
    if (!src || failed) return;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "orivelo-scene-ready") {
        readyRef.current = true;
        setReady(true);
        if (!motionEnabled || document.hidden) {
          frame.current?.contentWindow?.postMessage({ type: "orivelo-scene-pause" }, "*");
        }
      }
      if (event.data?.type === "orivelo-scene-failed") {
        readyRef.current = false;
        setReady(false);
        setFailed(true);
      }
    };

    addEventListener("message", onMessage);

    const timeout = setTimeout(() => {
      if (!readyRef.current) {
        setFailed(true);
      }
    }, 28000);

    let lastY = scrollY;
    let scrollRaf = 0;
    const onScroll = () => {
      if (!motionEnabled || scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        const nowY = scrollY;
        const dy = nowY - lastY;
        lastY = nowY;
        scrollRaf = 0;
        if (Math.abs(dy) > 0.2) {
          frame.current?.contentWindow?.postMessage({ type: "orivelo-scene-scroll", dy }, "*");
        }
      });
    };

    const finePointer = matchMedia("(hover: hover) and (pointer: fine)").matches;
    let pointerRaf = 0;
    let px = 0.5;
    let py = 0.5;
    const onPointerMove = (e: PointerEvent) => {
      if (!motionEnabled || !finePointer) return;
      px = e.clientX / Math.max(1, innerWidth);
      py = e.clientY / Math.max(1, innerHeight);
      if (pointerRaf) return;
      pointerRaf = requestAnimationFrame(() => {
        pointerRaf = 0;
        frame.current?.contentWindow?.postMessage({ type: "orivelo-scene-pointer", x: px, y: py }, "*");
      });
    };

    addEventListener("scroll", onScroll, { passive: true });
    if (finePointer) {
      addEventListener("pointermove", onPointerMove, { passive: true });
    }

    return () => {
      clearTimeout(timeout);
      cancelAnimationFrame(scrollRaf);
      cancelAnimationFrame(pointerRaf);
      removeEventListener("message", onMessage);
      removeEventListener("scroll", onScroll);
      if (finePointer) {
        removeEventListener("pointermove", onPointerMove);
      }
    };
  }, [src, failed, motionEnabled]);

  const handleToggle = () => {
    if (failed) {
      readyRef.current = false;
      setFailed(false);
      setReady(false);
      setUserOverride(true);
      setMotionEnabled(true);
      setSrc(makeSceneDocument(location.origin));
      return;
    }
    const next = !motionEnabled;
    setUserOverride(next);
    setMotionEnabled(next);
    if (next && !src) {
      setSrc(makeSceneDocument(location.origin));
    }
  };

  const isActive = motionEnabled && !failed;

  return (
    <>
      <div className="fh-scene" aria-hidden="true">
        <div className="fh-atmosphere" />
        {!failed && src && (
          <iframe
            ref={frame}
            data-ready={ready ? "true" : undefined}
            className={ready && isActive ? "fh-frame is-ready" : ready ? "fh-frame is-paused" : "fh-frame"}
            title="Decorative Fernhollow 3D landscape"
            tabIndex={-1}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={src}
          />
        )}
        <div className="fh-shade" />
      </div>
      <button
        className="fh-motion"
        type="button"
        onClick={handleToggle}
        aria-label={isActive ? "Pause 3D motion" : "Enable 3D motion"}
      >
        <span className={isActive ? "fh-motion-dot is-on" : "fh-motion-dot"} aria-hidden="true" />
        <span>{isActive ? "Pause motion" : "Enable 3D motion"}</span>
      </button>
    </>
  );
}

export function FernhollowExperience() {
  const [scrolled, setScrolled] = useState(false);
  const [activeChapter, setActiveChapter] = useState<string>("code");
  const [gustActive, setGustActive] = useState(false);
  const mobileMenuRef = useRef<HTMLDetailsElement>(null);
  const heroRef = useRef<HTMLElement>(null);

  const { scrollYProgress } = useScroll();
  const progressScale = useSpring(scrollYProgress, {
    stiffness: 220,
    damping: 32,
    restDelta: 0.001,
  });

  const { scrollYProgress: heroProgress } = useScroll({
    target: heroRef,
    offset: ["start start", "end start"],
  });
  const heroY = useTransform(heroProgress, [0, 1], [0, -56]);
  const heroOpacity = useTransform(heroProgress, [0, 0.85], [1, 0.14]);
  const heroScale = useTransform(heroProgress, [0, 1], [1, 0.96]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 40);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Track active chapter for the subtle desktop progress rail.
  useEffect(() => {
    const sections = CHAPTERS.map((c) => document.getElementById(c.id)).filter(
      (el): el is HTMLElement => Boolean(el),
    );
    if (!sections.length) return;
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
        if (visible[0]?.target.id) {
          setActiveChapter(visible[0].target.id);
        }
      },
      { rootMargin: "-25% 0px -35% 0px", threshold: [0.15, 0.4, 0.65] },
    );
    sections.forEach((s) => io.observe(s));
    return () => io.disconnect();
  }, []);

  // Close mobile <details> menu on Escape or outside click.
  useEffect(() => {
    const closeMenu = () => {
      if (mobileMenuRef.current) mobileMenuRef.current.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    const onClick = (e: MouseEvent) => {
      const el = mobileMenuRef.current;
      if (el?.open && !el.contains(e.target as Node)) {
        el.open = false;
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick);
    };
  }, []);

  const closeMobileMenu = useCallback(() => {
    if (mobileMenuRef.current) mobileMenuRef.current.open = false;
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <div className="fh-shell">
        <Scene gustActive={gustActive} />
        <a className="fh-skip" href="#main">
          Skip to content
        </a>

        <header className={`fh-header ${scrolled ? "is-scrolled" : ""}`}>
          <Link href="/" className="fh-brand">
            Orivelo<span> AI</span>
          </Link>

          <nav className="fh-desktop-nav" aria-label="Main navigation">
            {NAV_LINKS.map((link) => (
              <Link key={link.href} href={link.href} className="fh-nav-link">
                {link.label}
              </Link>
            ))}
          </nav>

          <div className="fh-header-actions">
            <Link href="/auth" className="fh-login">
              Log in
            </Link>
            <MagneticButton strength={0.18}>
              <Link href="/workspace" className="fh-pill fh-header-cta">
                Open workspace <span aria-hidden="true">↗</span>
              </Link>
            </MagneticButton>

            <details ref={mobileMenuRef} className="fh-mobile-nav">
              <summary aria-label="Navigation menu">Menu</summary>
              <nav aria-label="Mobile navigation">
                {NAV_LINKS.map((link) => (
                  <Link key={link.href} href={link.href} onClick={closeMobileMenu}>
                    {link.label}
                  </Link>
                ))}
                <Link href="/roadmap" onClick={closeMobileMenu}>
                  Roadmap
                </Link>
                <Link href="/faq" onClick={closeMobileMenu}>
                  FAQ
                </Link>
                <Link href="/auth" onClick={closeMobileMenu}>
                  Log in
                </Link>
                <Link href="/workspace" className="fh-mobile-primary" onClick={closeMobileMenu}>
                  Open workspace ↗
                </Link>
              </nav>
            </details>
          </div>

          <motion.div
            className="fh-scroll-progress"
            style={{ scaleX: progressScale }}
            aria-hidden="true"
          />
        </header>

        <nav className="fh-chapter-rail" aria-label="Section progress">
          {CHAPTERS.map((chapter) => (
            <a
              key={chapter.id}
              href={`#${chapter.id}`}
              className={activeChapter === chapter.id ? "fh-rail-link is-active" : "fh-rail-link"}
              aria-label={`Jump to ${chapter.kicker}`}
            >
              <span className="fh-rail-pip" aria-hidden="true" />
              <span className="fh-rail-label">{chapter.index}</span>
            </a>
          ))}
        </nav>

        <main id="main" className="fh-main">
          <section ref={heroRef} className="fh-hero" aria-labelledby="fh-title">
            <motion.div
              className="fh-hero-content"
              style={{ y: heroY, opacity: heroOpacity, scale: heroScale }}
            >
              <p className="fh-kicker">AI Engineering Workspace</p>
              <h1 id="fh-title">
                Intelligence
                <br />
                in motion.
              </h1>
              <p className="fh-lead">
                An AI code editor, debugger, and backend engineering workspace built for clarity,
                control, and real software delivery.
              </p>
              <div className="fh-hero-actions">
                <MagneticButton>
                  <Link
                    className="fh-pill fh-pill-lg"
                    href="/workspace"
                    onMouseEnter={() => setGustActive(true)}
                    onMouseLeave={() => setGustActive(false)}
                    onFocus={() => setGustActive(true)}
                    onBlur={() => setGustActive(false)}
                  >
                    Start building <span aria-hidden="true">↗</span>
                  </Link>
                </MagneticButton>
                <MagneticButton strength={0.18}>
                  <Link className="fh-outline fh-pill-lg" href="/auth?mode=register">
                    Create account
                  </Link>
                </MagneticButton>
              </div>
            </motion.div>

            <a
              className="fh-scroll"
              href="#possibilities"
              aria-label="Explore Orivelo"
              onMouseEnter={() => setGustActive(true)}
              onMouseLeave={() => setGustActive(false)}
              onFocus={() => setGustActive(true)}
              onBlur={() => setGustActive(false)}
            >
              <span aria-hidden="true">↓</span>
            </a>
          </section>

          <section className="fh-intro" id="possibilities" aria-labelledby="fh-intro-title">
            <motion.div
              className="fh-intro-inner"
              initial={{ opacity: 0, y: 24 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, amount: 0.35 }}
              transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
            >
              <p className="fh-kicker">The workspace</p>
              <h2 id="fh-intro-title">
                Engineering deserves
                <br />
                room to breathe.
              </h2>
              <p className="fh-intro-copy">
                Move from architecture notes to multi-file patches without losing context. Every
                capability below connects directly to your working Orivelo workspace.
              </p>
              <div className="fh-pillars">
                {PILLARS.map((pillar) => (
                  <a key={pillar.label} href={pillar.href} className="fh-pillar">
                    <span className="fh-pillar-title">{pillar.label}</span>
                    <span className="fh-pillar-detail">{pillar.detail}</span>
                  </a>
                ))}
              </div>
            </motion.div>
          </section>

          <div className="fh-chapters">
            {CHAPTERS.map((chapter, index) => (
              <section
                className={`fh-chapter ${index % 2 === 1 ? "is-reversed" : ""}`}
                key={chapter.id}
                id={chapter.id}
                aria-labelledby={`fh-${chapter.id}`}
              >
                <motion.div
                  className="fh-chapter-content"
                  initial={{ opacity: 0, y: 28 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, amount: 0.28 }}
                  transition={{ duration: 0.68, ease: [0.22, 1, 0.36, 1] }}
                >
                  <p className="fh-kicker">
                    <span className="fh-chapter-num">{chapter.index}</span>
                    <span>{chapter.kicker}</span>
                  </p>
                  <h2 id={`fh-${chapter.id}`}>{chapter.title}</h2>
                  <p className="fh-copy">{chapter.copy}</p>
                  <ul className="fh-cap-list" aria-label={`${chapter.kicker} capabilities`}>
                    {chapter.capabilities.map((cap) => (
                      <li key={cap}>{cap}</li>
                    ))}
                  </ul>
                  <Link className="fh-text-link" href={chapter.href}>
                    <span>{chapter.routeLabel}</span>
                    <span aria-hidden="true">↗</span>
                  </Link>
                </motion.div>

                <motion.div
                  className={`fh-arch ${chapter.archVariant}`}
                  aria-hidden="true"
                  initial={{ opacity: 0, y: 32, scale: 0.96 }}
                  whileInView={{ opacity: 1, y: 0, scale: 1 }}
                  viewport={{ once: true, amount: 0.22 }}
                  transition={{ duration: 0.78, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}
                >
                  <div className="fh-arch-glass">
                    <span className="fh-arch-botanical" />
                    <span className="fh-arch-mist" />
                    <span className="fh-arch-index">{chapter.index}</span>
                    <div className="fh-arch-caption">
                      <span className="fh-arch-caption-kicker">{chapter.kicker}</span>
                      <span className="fh-arch-caption-meta">{chapter.capabilities[0]} · {chapter.capabilities[1]}</span>
                    </div>
                  </div>
                </motion.div>
              </section>
            ))}
          </div>

          <section className="fh-final" aria-labelledby="fh-final-title">
            <motion.div
              className="fh-final-inner"
              initial={{ opacity: 0, y: 26 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, amount: 0.3 }}
              transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
            >
              <p className="fh-kicker">Orivelo AI</p>
              <h2 id="fh-final-title">
                Bring your next
                <br />
                system to life.
              </h2>
              <p>
                Open a multi-file coding project, trace a bug, or start a technical conversation.
                Everything stays in one calm workspace.
              </p>
              <div className="fh-hero-actions">
                <MagneticButton>
                  <Link
                    className="fh-pill fh-pill-lg"
                    href="/workspace"
                    onMouseEnter={() => setGustActive(true)}
                    onMouseLeave={() => setGustActive(false)}
                    onFocus={() => setGustActive(true)}
                    onBlur={() => setGustActive(false)}
                  >
                    Open your workspace <span aria-hidden="true">↗</span>
                  </Link>
                </MagneticButton>
                <MagneticButton strength={0.18}>
                  <Link className="fh-outline fh-pill-lg" href="/docs">
                    Read documentation
                  </Link>
                </MagneticButton>
              </div>
            </motion.div>
          </section>
        </main>

        <footer className="fh-footer">
          <div className="fh-footer-brand">
            <Link href="/" className="fh-brand">
              Orivelo<span> AI</span>
            </Link>
            <p>Intelligence in motion. Built for serious software engineering.</p>
          </div>
          <nav aria-label="Product">
            <span className="fh-footer-heading">Product</span>
            <Link href="/features">Features</Link>
            <Link href="/how-it-works">How it works</Link>
            <Link href="/docs">Documentation</Link>
            <Link href="/roadmap">Roadmap</Link>
          </nav>
          <nav aria-label="Company">
            <span className="fh-footer-heading">Company</span>
            <Link href="/about">About</Link>
            <Link href="/faq">FAQ</Link>
            <Link href="/contact">Contact</Link>
            <Link href="/workspace">Workspace</Link>
          </nav>
          <nav aria-label="Legal">
            <span className="fh-footer-heading">Legal</span>
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms</Link>
            <Link href="/security">Security</Link>
            <Link href="/cookies">Cookies</Link>
            <Link href="/data-retention">Data retention</Link>
            <Link href="/acceptable-use">Acceptable use</Link>
          </nav>
          <div className="fh-footer-bottom">
            <p className="fh-copyright">© 2026 Orivelo AI</p>
            <div className="fh-footer-bottom-links">
              <Link href="/auth">Log in</Link>
              <Link href="/auth?mode=register">Create account</Link>
            </div>
          </div>
        </footer>
      </div>
    </MotionConfig>
  );
}
