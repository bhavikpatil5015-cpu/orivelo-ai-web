"use client";
import { useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { DEFAULT_WORKERS_AI_MODEL, type ModelOption } from "@/lib/models";
import { RouteIcon } from "./route-icon";

export function ModelPickerButton({selectedModel=DEFAULT_WORKERS_AI_MODEL,onSelect}: {selectedModel?: string; onSelect?: (model:string)=>void}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("Checking availability…");
  const [models, setModels] = useState<ModelOption[]>([]);
  const trigger = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    fetch("/api/models", { cache: "no-store", signal: controller.signal })
      .then(r => { if (!r.ok) throw Error("Unavailable"); return r.json(); })
      .then(data => { setModels(Array.isArray(data.models) ? data.models : []); setStatus(data.velonaAvailable ? "Free and prepaid models available" : "Paid inference disabled or unavailable"); })
      .catch(() => { if (!controller.signal.aborted) setStatus("Status could not be checked"); });
    done.current?.focus();
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    window.addEventListener("keydown", key);
    return () => { controller.abort(); window.removeEventListener("keydown", key); };
  }, [open]);
  function close() { setOpen(false); trigger.current?.focus(); }
  const paid = models.filter(m=>m.provider==="velona" && m.status==="available");
  const choices = [{id:DEFAULT_WORKERS_AI_MODEL,label:models.find(m=>m.id===DEFAULT_WORKERS_AI_MODEL)?.shortLabel ?? "Default free model",detail:"Free quota",disabled:false},
    ...(paid.length ? [{id:"velona:auto",label:"Auto (Velona)",detail:"Prepaid · capability-aware routing",disabled:false}] : []),
    ...paid.map(m=>({id:m.id,label:m.shortLabel,detail:"Prepaid · estimated ₹"+m.pricing.promptPerMillion+"/₹"+m.pricing.completionPerMillion+" per 1M input/output tokens",disabled:false}))];
  return <>
    <button ref={trigger} type="button" className="cmp-route-pill" aria-haspopup="dialog" aria-expanded={open} aria-label="Route: select model" onClick={() => { setStatus("Checking availability…"); setModels([]); setOpen(true); }}>
      <RouteIcon size={16} className="cmp-route-icon" /><span className="cmp-route-label">Route</span>
    </button>
    {open && <div className="ms-backdrop" role="presentation" onClick={close}>
      <div className="ms-sheet" role="dialog" aria-modal="true" aria-label="Select model" onClick={e => e.stopPropagation()}>
        <div className="ms-header"><span className="ms-title">Select model</span><button type="button" className="ms-close" aria-label="Close model menu" onClick={close}><X size={15}/></button></div>
        <div className="ms-list" role="listbox" aria-label="Models">
          {choices.map(m=><button key={m.id} type="button" className={"ms-row"+(selectedModel===m.id?" selected":"")} role="option" aria-selected={selectedModel===m.id} disabled={m.disabled || !onSelect} onClick={()=>{onSelect?.(m.id);close();}}><span className="ms-name">{m.label}<small className="ms-detail">{m.detail}</small></span>{selectedModel===m.id && <Check size={16} className="ms-check" aria-hidden="true"/>}</button>)}
        </div>
        <p aria-live="polite" className="ms-detail">{status}</p>
        <button ref={done} type="button" className="ms-done" onClick={close}>Done</button>
      </div>
    </div>}
  </>;
}
