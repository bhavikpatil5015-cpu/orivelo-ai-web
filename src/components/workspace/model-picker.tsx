"use client";
import { useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { DEFAULT_WORKERS_AI_MODEL } from "@/lib/models";
import { RouteIcon } from "./route-icon";

export function ModelPickerButton() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("Checking availability…");
  const trigger = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    fetch("/api/models", { cache: "no-store", signal: controller.signal })
      .then(r => { if (!r.ok) throw Error("Unavailable"); return r.json(); })
      .then(data => setStatus(data.models?.some((m: { id: string; status: string }) => m.id === DEFAULT_WORKERS_AI_MODEL && m.status === "available") ? "Available · free quota" : "Unavailable · check AI binding or quota"))
      .catch(() => { if (!controller.signal.aborted) setStatus("Status could not be checked"); });
    done.current?.focus();
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    window.addEventListener("keydown", key);
    return () => { controller.abort(); window.removeEventListener("keydown", key); };
  }, [open]);
  function close() { setOpen(false); trigger.current?.focus(); }
  return <>
    <button ref={trigger} type="button" className="cmp-route-pill" aria-haspopup="dialog" aria-expanded={open} aria-label="Route: select model" onClick={() => { setStatus("Checking availability…"); setOpen(true); }}>
      <RouteIcon size={16} className="cmp-route-icon" /><span className="cmp-route-label">Route</span>
    </button>
    {open && <div className="ms-backdrop" role="presentation" onClick={close}>
      <div className="ms-sheet" role="dialog" aria-modal="true" aria-label="Select model" onClick={e => e.stopPropagation()}>
        <div className="ms-header"><span className="ms-title">Select model</span><button type="button" className="ms-close" aria-label="Close model menu" onClick={close}><X size={15}/></button></div>
        <div className="ms-list" role="listbox" aria-label="Models">
          <div className="ms-row selected" role="option" aria-selected="true"><span className="ms-glyph" aria-hidden="true">Q</span><span className="ms-name">Qwen 3.8 27B</span><Check size={16} className="ms-check" aria-hidden="true"/></div>
        </div>
        <p aria-live="polite" className="ms-detail">{status}</p>
        <button ref={done} type="button" className="ms-done" onClick={close}>Done</button>
      </div>
    </div>}
  </>;
}
