import { useEffect, useState } from "react";
import { Image as ImageIcon } from "lucide-react";
import { getAttachmentRemoteUrl } from "../api";
import type { PromptAttachment } from "../types";
import { attachmentDataUrlCache } from "../utils/attachmentDataUrlCache";
import { resolveAttachmentSrc } from "../utils/attachments";

export default function AttachmentThumbnail({
  att,
  alt,
  className,
}: {
  att: PromptAttachment;
  alt: string;
  className?: string;
}) {
  const inlineSrc = att.data
    ? `data:${att.mimeType};base64,${att.data}`
    : att.id
      ? getAttachmentRemoteUrl(att.id, "thumb") ??
        attachmentDataUrlCache.get(`${att.id}:thumb`) ??
        null
      : null;
  const [src, setSrc] = useState<string | null>(inlineSrc);

  useEffect(() => {
    if (inlineSrc) {
      setSrc(inlineSrc);
      return;
    }
    let cancelled = false;
    void resolveAttachmentSrc(att, "thumb").then((resolved) => {
      if (!cancelled && resolved) {
        setSrc(resolved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [att, inlineSrc]);

  if (!src) {
    return (
      <span
        aria-label={alt}
        className={`inline-flex items-center justify-center rounded bg-muted/60 text-muted-foreground animate-pulse shrink-0 ${className ?? ""}`}
      >
        <ImageIcon className="h-3.5 w-3.5" />
      </span>
    );
  }
  return <img src={src} alt={alt} loading="lazy" className={className} />;
}
