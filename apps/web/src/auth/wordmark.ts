import type { Html } from "effect/ui/html";

export const wordmark = <Msg>(h: Html.H<Msg>) =>
  h.div
    .class("px-[0.4rem] text-[1.375rem] font-[750] tracking-[-0.05rem]")
    .children("poppet", h.span.class("text-accent").children("."));
