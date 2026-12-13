import { useEffect, useRef, useState } from "react";
import { request } from "../services/api.js";

const previewMimes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function legacyAttachmentUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

export default function ProtectedAttachment({ file, path, workspaceId, pending = false }) {
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const lifetime = useRef(null);
  const image = previewMimes.has(file.mimeType);
  const options = { workspaceId: pending ? null : workspaceId, responseType: "blob", cache: "no-store", timeoutMs: 65000 };
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    let objectUrl;
    if (image) {
      request(path, {
        workspaceId: pending ? null : workspaceId, responseType: "blob", cache: "no-store",
        timeoutMs: 65000, signal: controller.signal,
      }).then((blob) => {
        if (controller.signal.aborted || !previewMimes.has(blob.type)) return;
        objectUrl = URL.createObjectURL(blob);
        setPreview(objectUrl);
      }).catch(() => {
        if (!controller.signal.aborted) setError("Preview unavailable.");
      });
    }
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [image, lifetime, path, pending, workspaceId]);

  const download = async () => {
    const controller = lifetime.current;
    if (!controller || controller.signal.aborted) return;
    setDownloading(true);
    setError("");
    try {
      const blob = await request(path + "?download=1", { ...options, signal: controller.signal });
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.name || "Attachment";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (!controller.signal.aborted) setError("Attachment unavailable.");
    } finally {
      if (!controller.signal.aborted) setDownloading(false);
    }
  };

  return <span className="protected-attachment">
    {preview && <img src={preview} alt={file.name || "Shared image"} />}
    {!pending && <button type="button" className="secondary-button" onClick={download} disabled={downloading}>
      {downloading ? "Downloading…" : file.name || "Download attachment"}
    </button>}
    {error && <small role="status">{error}</small>}
  </span>;
}
