"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUpRight, Pause, Play } from "lucide-react";
import { ribbonPose } from "./ribbon-layout";

const PANELS = [
  { title: "Assistant", category: "Think", tone: "amber", detail: "Chat, write and reason in your language." },
  { title: "Agent", category: "Plan", tone: "blue", detail: "Work through complex tasks, step by step." },
  { title: "Code Editor", category: "Build", tone: "green", detail: "Explore projects and review coordinated code changes." },
  { title: "Web Research", category: "Discover", tone: "violet", detail: "Research with sources and citations." },
  { title: "Automations", category: "Connect", tone: "orange", detail: "Organize recurring tasks and workflows." },
  { title: "Your Workspace", category: "Focus", tone: "silver", detail: "Keep conversations, files and settings together." },
] as const;

export function RibbonHero() {
  const track = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const deck = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const root = track.current;
    const scene = stage.current;
    const gallery = deck.current;
    if (!root || !scene || !gallery) return;
    const cards = Array.from(gallery.querySelectorAll<HTMLElement>(".orv-ribbon-card"));
    const desktop = window.matchMedia("(min-width: 900px) and (min-height: 650px) and (prefers-reduced-motion: no-preference)");
    let frame = 0;
    let isVisible = true;

    const paint = () => {
      frame = 0;
      if (!desktop.matches || paused || !isVisible || document.hidden) return;
      const width = gallery.clientWidth;
      const height = gallery.clientHeight;
      const travel = Math.max(1, root.offsetHeight - scene.offsetHeight);
      const progress = Math.min(1, Math.max(0, -root.getBoundingClientRect().top / travel));
      cards.forEach((card, index) => {
        const pose = ribbonPose(width, height, index, progress);
        card.style.width = `${pose.width}px`;
        card.style.height = `${pose.height}px`;
        card.style.transform = `translate3d(${pose.x - pose.width / 2}px, ${pose.y - pose.height / 2}px, ${pose.z}px) rotateY(${pose.rotateY}deg) rotateZ(${pose.rotateZ}deg) scale(${pose.scale})`;
      });
    };
    const schedule = () => {
      if (!frame && desktop.matches && !paused && isVisible && !document.hidden) {
        frame = window.requestAnimationFrame(paint);
      }
    };
    const configure = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      const enabled = desktop.matches && !paused;
      root.dataset.enhanced = String(enabled);
      if (enabled) paint();
      else cards.forEach((card) => {
        card.style.removeProperty("width");
        card.style.removeProperty("height");
        card.style.removeProperty("transform");
      });
    };
    const observer = new IntersectionObserver(([entry]) => {
      isVisible = entry.isIntersecting;
      root.dataset.active = String(isVisible && !paused && !document.hidden);
      if (isVisible) schedule();
    });
    const resize = new ResizeObserver(schedule);
    const visibility = () => {
      root.dataset.active = String(isVisible && !paused && !document.hidden);
      schedule();
    };
    observer.observe(root);
    resize.observe(gallery);
    desktop.addEventListener("change", configure);
    window.addEventListener("scroll", schedule, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    root.dataset.active = String(!paused && !document.hidden);
    configure();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      desktop.removeEventListener("change", configure);
      window.removeEventListener("scroll", schedule);
      document.removeEventListener("visibilitychange", visibility);
      root.dataset.enhanced = "false";
      root.dataset.active = "false";
      cards.forEach((card) => {
        card.style.removeProperty("width");
        card.style.removeProperty("height");
        card.style.removeProperty("transform");
      });
    };
  }, [paused]);

  return (
    <section ref={track} className="orv-ribbon-track" aria-labelledby="ribbon-heading" data-paused={paused}>
      <div ref={stage} className="orv-ribbon-stage">
        <div className="orv-ribbon-intro">
          <h1 id="ribbon-heading" className="orv-ribbon-title">Intelligence<br />in motion<span>.</span></h1>
          <div className="orv-ribbon-aside">
            <p>From a question to a working project. One AI workspace to think, research, code and automate.</p>
            <Link className="orv-ribbon-cta" href="/auth?mode=register">
              Start building <ArrowUpRight size={18} aria-hidden="true" />
            </Link>
          </div>
        </div>
        <div className="orv-ribbon-deck" ref={deck} aria-label="Orivelo product gallery">
          {PANELS.map((panel) => (
            <article className={`orv-ribbon-card orv-ribbon-${panel.tone}`} key={panel.title}>
              <div className="orv-ribbon-art" aria-hidden="true" />
              <div className="orv-ribbon-caption">
                <span className="orv-ribbon-category">{panel.category}</span>
                <h2>{panel.title}</h2>
                <p>{panel.detail}</p>
              </div>
            </article>
          ))}
        </div>
        <div className="orv-ribbon-foot">
          <p>Built for the way ideas become real work.</p>
          <button type="button" className="orv-ribbon-motion" onClick={() => setPaused((value) => !value)} aria-pressed={paused}>
            {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
            {paused ? "Enable motion" : "Pause motion"}
          </button>
          <a href="#products" className="orv-ribbon-scroll">Explore the workspace <ArrowDown size={16} aria-hidden="true" /></a>
        </div>
      </div>
    </section>
  );
}
