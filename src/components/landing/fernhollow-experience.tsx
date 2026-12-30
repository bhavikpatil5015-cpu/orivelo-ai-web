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
  artKey: string;
  artAlt: string;
  artCaption: string;
}

const PILLARS = [
  { label: "Assistant", detail: "Fast reasoning · Streaming Markdown · Multilingual", href: "#assistant" },
  { label: "Agent Mode", detail: "Sequential planning · Deep research · Verification", href: "#agent" },
  { label: "Web Research", detail: "Cited sources · Live page inspection · Grounded answers", href: "#research" },
] as const;

const HERO_INDEX = [
  { label: "Assistant", href: "#assistant" },
  { label: "Agent", href: "#agent" },
  { label: "Reasoning", href: "#reasoning" },
  { label: "Coding Help", href: "#coding" },
  { label: "Research", href: "#research" },
  { label: "Memory", href: "#memory" },
  { label: "Security", href: "#security" },
] as const;

const CHAPTERS: readonly ChapterItem[] = [
  {
    id: "assistant",
    index: "01",
    kicker: "Assistant",
    title: "Think clearly through every decision.",
    copy: "Fast, streaming conversational AI for writing, analysis, problem-solving, and everyday assistance in the language that feels most natural.",
    capabilities: ["Streaming Markdown", "Thread Context", "Multilingual Support", "File Analysis"],
    routeLabel: "Start a Conversation",
    href: "/workspace",
    archVariant: "fh-arch-0",
    artKey: "assistant",
    artAlt:
      "Two organic hand-blown smoked-lavender and warm-alabaster glass vessels floating in equilibrium joined by a luminous meniscus",
    artCaption: "Calm, context-aware dialogue",
  },
  {
    id: "agent",
    index: "02",
    kicker: "Agent",
    title: "Turn intent into ordered reasoning.",
    copy: "Give Orivelo a complex goal. Agent mode decomposes work into transparent sequential steps, verifies key details, and delivers a structured report right in chat.",
    capabilities: ["Sequential Planning", "Web Research", "Structured Reports", "Honest Limits"],
    routeLabel: "Launch Agent",
    href: "/workspace",
    archVariant: "fh-arch-1",
    artKey: "agent",
    artAlt:
      "Ascending spiral of translucent amethyst quartz planes suspended along brushed champagne guide filaments through twilight mist",
    artCaption: "Stepwise planning with full transparency",
  },
  {
    id: "reasoning",
    index: "03",
    kicker: "Advanced Reasoning",
    title: "Trace deeper. Verify every assumption.",
    copy: "Break down multi-part questions, compare trade-offs with evidence, spot logical gaps, and receive concise, grounded answers with zero robotic filler.",
    capabilities: ["Root-Cause Analysis", "Evidence Synthesis", "Structured Checks", "Clear Trade-offs"],
    routeLabel: "Explore Workspace",
    href: "/workspace",
    archVariant: "fh-arch-2",
    artKey: "debugging",
    artAlt:
      "Precision smoked crystal optical lenses and brushed brass aperture rings focusing scattered misty rays into a single warm ivory pinpoint",
    artCaption: "Optical precision for complex questions",
  },
  {
    id: "coding",
    index: "04",
    kicker: "Coding Intelligence",
    title: "Write, review, and debug right in chat.",
    copy: "Get clear code generation, architecture guidance, API design, SQL schemas, and root-cause debugging directly inside your conversation — without IDE clutter.",
    capabilities: ["Code Generation", "Debugging Help", "API & SQL Design", "Security Reviews"],
    routeLabel: "Open Workspace",
    href: "/workspace",
    archVariant: "fh-arch-3",
    artKey: "code",
    artAlt:
      "Sculptural smoked obsidian glass monoliths and fluted champagne-framed planes catching twilight light beside a refracted botanical silhouette",
    artCaption: "Focused software engineering guidance in chat",
  },
  {
    id: "research",
    index: "05",
    kicker: "Web Research",
    title: "Verify facts beyond the prompt.",
    copy: "Ground answers with read-only web search and cited sources. Optional browser sessions inspect live pages where permissions and server bindings allow.",
    capabilities: ["Read-Only Web Search", "Cited Sources", "Live Page Inspection", "Permission-Gated"],
    routeLabel: "Explore Capabilities",
    href: "/features",
    archVariant: "fh-arch-4",
    artKey: "research",
    artAlt:
      "Smoked-quartz prism blades and satin pewter astronomical meridian rings illuminating preserved botanical flora sealed inside clear crystal",
    artCaption: "Grounded discovery with cited evidence",
  },
  {
    id: "memory",
    index: "06",
    kicker: "History & Sync",
    title: "Pick up every conversation seamlessly.",
    copy: "Conversations, response preferences, and private TXT, MD, or CSV attachments stay synchronized across sessions with offline snapshot recovery.",
    capabilities: ["Cloud Sync", "Private Attachments", "Pin & Search", "Full Data Export"],
    routeLabel: "Open Workspace",
    href: "/workspace",
    archVariant: "fh-arch-5",
    artKey: "backend",
    artAlt:
      "Serene subterranean fluted basalt vault with stacked smoked-glass strata, bronze conduits, and still water reflecting a warm ivory arch",
    artCaption: "Reliable persistence across every session",
  },
  {
    id: "security",
    index: "07",
    kicker: "Security & Privacy",
    title: "Built with minimal attack surface.",
    copy: "Per-user Row-Level Security, server-side rate limits, prompt-injection fencing, and transparent quota controls keep your data isolated and predictable.",
    capabilities: ["Row-Level Security", "Rate Limiting", "SSRF Guardrails", "Data Controls"],
    routeLabel: "Review Security",
    href: "/security",
    archVariant: "fh-arch-6",
    artKey: "automations",
    artAlt:
      "Sculptural kinetic mobile of concentric obsidian and champagne orbital arcs with frosted opal glass counterweights gliding in twilight mist",
    artCaption: "Strict isolation and predictable safeguards",
  },
];

const NAV_LINKS = [
  { label: "Features", href: "/features" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Docs", href: "/docs" },
  { label: "About", href: "/about" },
] as const;

const ASSET_VER = "2";

function makeSceneDocument(origin: string) {
  // Opaque-origin sandbox: no access to app cookies, navigation, forms, or arbitrary network hosts.
  const base = origin + "/fernhollow/";
  const scripts = [
    ...Array.from({ length: 8 }, (_, i) => "texture-" + String(i).padStart(2, "0") + ".js?v=" + ASSET_VER),
    ...Array.from({ length: 17 }, (_, i) => "chunk-" + String(i).padStart(2, "0") + ".js"),
    "boot.js?v=" + ASSET_VER,
    "petals.js?v=" + ASSET_VER,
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
  occludedByFooter: boolean;
}

function Scene({ gustActive, occludedByFooter }: SceneProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const readyRef = useRef(false);
  const [motionEnabled, setMotionEnabled] = useState(false);
  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const [src, setSrc] = useState("");
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;

    const evaluateDefault = () => {
      if (userOverride !== null) return;
      // Enable adaptive cinematic WebGL on capable mobile, tablet, and desktop devices;
      // boot.js scales DPR dynamically based on device class and live frame rate.
      const shouldRun = !query.matches && !conn?.saveData;
      setMotionEnabled(shouldRun);
      if (shouldRun && !src) {
        setSrc(makeSceneDocument(location.origin));
      }
    };

    const raf = requestAnimationFrame(evaluateDefault);
    query.addEventListener("change", evaluateDefault);

    return () => {
      cancelAnimationFrame(raf);
      query.removeEventListener("change", evaluateDefault);
    };
  }, [userOverride, src]);

  // Pause/resume WebGL & petals smoothly on tab visibility, user toggle, or footer occlusion.
  useEffect(() => {
    const syncPlayback = () => {
      const win = frame.current?.contentWindow;
      if (!win) return;
      if (document.hidden || !motionEnabled || occludedByFooter) {
        win.postMessage({ type: "orivelo-scene-pause" }, "*");
      } else if (readyRef.current) {
        win.postMessage({ type: "orivelo-scene-resume" }, "*");
      }
    };
    document.addEventListener("visibilitychange", syncPlayback);
    syncPlayback();
    return () => document.removeEventListener("visibilitychange", syncPlayback);
  }, [motionEnabled, occludedByFooter]);

  // Forward petal gust state on hero scroll/CTA hover.
  useEffect(() => {
    if (!readyRef.current || !motionEnabled || occludedByFooter) return;
    frame.current?.contentWindow?.postMessage({ type: "orivelo-scene-gust", active: gustActive }, "*");
  }, [gustActive, motionEnabled, occludedByFooter]);

  // Listen to scene readiness/errors and synchronize scroll + fine pointer parallax.
  useEffect(() => {
    if (!src || failed) return;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "orivelo-scene-ready") {
        readyRef.current = true;
        setReady(true);
        if (!motionEnabled || document.hidden || occludedByFooter) {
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
      if (!motionEnabled || occludedByFooter || scrollRaf) return;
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
      if (!motionEnabled || !finePointer || occludedByFooter) return;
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
  }, [src, failed, motionEnabled, occludedByFooter]);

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

interface ChapterSectionProps {
  chapter: ChapterItem;
  reversed: boolean;
}

function ChapterSection({ chapter, reversed }: ChapterSectionProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ["start end", "end start"],
  });

  // Subtle depth-based parallax synced to scroll without heavy layout thrash.
  const artY = useTransform(scrollYProgress, [0, 1], [-22, 22]);
  const artScale = useTransform(scrollYProgress, [0, 0.5, 1], [1.09, 1.04, 1.08]);

  const base = `/fernhollow/art/${chapter.artKey}`;

  return (
    <section
      ref={sectionRef}
      className={`fh-chapter ${reversed ? "is-reversed" : ""}`}
      id={chapter.id}
      aria-labelledby={`fh-${chapter.id}`}
    >
      <motion.div
        className="fh-chapter-content"
        initial={{ opacity: 0, y: 26 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.25 }}
        transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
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
        initial={{ opacity: 0, y: 34, scale: 0.965 }}
        whileInView={{ opacity: 1, y: 0, scale: 1 }}
        viewport={{ once: true, amount: 0.2 }}
        transition={{ duration: 0.85, delay: 0.06, ease: [0.22, 1, 0.36, 1] }}
      >
        <figure className="fh-arch-glass">
          <motion.div className="fh-arch-media" style={{ y: artY, scale: artScale }}>
            <picture>
              <source
                type="image/avif"
                srcSet={`${base}-576.avif 576w, ${base}-864.avif 864w`}
                sizes="(max-width: 960px) 90vw, (max-width: 1400px) 40vw, 520px"
              />
              <source
                type="image/webp"
                srcSet={`${base}-576.webp 576w, ${base}-864.webp 864w`}
                sizes="(max-width: 960px) 90vw, (max-width: 1400px) 40vw, 520px"
              />
              <img
                className="fh-arch-art"
                src={`${base}-864.webp`}
                alt={chapter.artAlt}
                width={864}
                height={1152}
                loading="lazy"
                decoding="async"
              />
            </picture>
          </motion.div>
          <span className="fh-arch-botanical" aria-hidden="true" />
          <span className="fh-arch-mist" aria-hidden="true" />
          <span className="fh-arch-index" aria-hidden="true">
            {chapter.index}
          </span>
          <figcaption className="fh-arch-caption">
            <span className="fh-arch-caption-kicker">{chapter.kicker}</span>
            <span className="fh-arch-caption-meta">{chapter.artCaption}</span>
          </figcaption>
        </figure>
      </motion.div>
    </section>
  );
}

export function FernhollowExperience() {
  const [scrolled, setScrolled] = useState(false);
  const [activeChapter, setActiveChapter] = useState<string>("code");
  const [gustActive, setGustActive] = useState(false);
  const [footerOccludes, setFooterOccludes] = useState(false);
  const mobileMenuRef = useRef<HTMLDetailsElement>(null);
  const heroRef = useRef<HTMLElement>(null);
  const footerRef = useRef<HTMLElement>(null);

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

  // Pause background WebGL when the solid footer fills nearly the entire viewport.
  useEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        setFooterOccludes(Boolean(entry && entry.intersectionRatio >= 0.92));
      },
      { threshold: [0, 0.92, 1] },
    );
    io.observe(el);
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
        <Scene gustActive={gustActive} occludedByFooter={footerOccludes} />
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
              <p className="fh-kicker">Assistant &amp; Agent Platform</p>
              <h1 id="fh-title">
                Intelligence
                <br />
                in motion.
              </h1>
              <p className="fh-lead">
                A focused AI Assistant and Agent platform built for clear reasoning,
                deep research, coding guidance, and reliable everyday intelligence.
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
              <nav className="fh-hero-index" aria-label="Workspace chapters">
                {HERO_INDEX.map((item) => (
                  <a key={item.href} href={item.href} className="fh-hero-index-link">
                    {item.label}
                  </a>
                ))}
              </nav>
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
              <ChapterSection key={chapter.id} chapter={chapter} reversed={index % 2 === 1} />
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

        <footer ref={footerRef} className="fh-footer">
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
