"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Download, ImagePlus, X } from "lucide-react";
import type { Market } from "@/lib/market";
import styles from "./product-room-preview.module.css";

const content = {
  BR: {
    title: "Ver como ficaria no seu cômodo",
    note: "Visualização ilustrativa. Tamanho e proporção podem variar no ambiente real.",
    privacy: "Sua foto fica neste dispositivo.",
    select: "Escolher foto do cômodo",
    replace: "Trocar foto",
    photoAlt: "Foto do seu cômodo",
    position: "Mover produto com as setas do teclado",
    drag: "Arraste o produto na foto para posicioná-lo.",
    size: "Tamanho",
    rotation: "Rotação",
    reset: "Restaurar posição e tamanho",
    download: "Baixar imagem",
    saving: "Gerando imagem…",
    loading: "Abrindo foto…",
    photoError: "Não foi possível abrir a foto. Tente uma imagem JPG, PNG ou WebP de até 25 MB.",
    productError: "Não foi possível carregar a imagem do produto.",
    exportError: "Não foi possível gerar a imagem. Tente novamente.",
    close: "Fechar",
  },
  US: {
    title: "See it in your room",
    note: "Illustrative preview. Size and proportions may vary in your actual room.",
    privacy: "Your photo stays on this device.",
    select: "Choose a room photo",
    replace: "Change photo",
    photoAlt: "Photo of your room",
    position: "Move product with the arrow keys",
    drag: "Drag the product on the photo to position it.",
    size: "Size",
    rotation: "Rotation",
    reset: "Reset position and size",
    download: "Download image",
    saving: "Generating image…",
    loading: "Opening photo…",
    photoError: "Could not open the photo. Try a JPG, PNG or WebP image up to 25 MB.",
    productError: "Could not load the product image.",
    exportError: "Could not generate the image. Please try again.",
    close: "Close",
  },
};

const photoSizeLimit = 25 * 1024 * 1024;
const exportSizeLimit = 2000;
const initialPlacement = { x: 0.5, y: 0.65, size: 100, rotation: 0 };

type Props = { imageUrl: string; productName: string; productSlug: string; market: Market };

export function ProductRoomPreview(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const noteId = useId();
  const [open, setOpen] = useState(false);
  const copy = content[props.market];

  return (
    <>
      <button type="button" className={styles.trigger} aria-haspopup="dialog" onClick={() => {
        dialog.current?.showModal();
        setOpen(true);
      }}>
        <ImagePlus size={18} aria-hidden="true" /> {copy.title}
      </button>
      <dialog ref={dialog} className={styles.dialog} aria-labelledby={titleId} aria-describedby={noteId} onClose={() => setOpen(false)}>
        <div className={styles.header}>
          <h2 id={titleId}>{copy.title}</h2>
          <button type="button" className={styles.close} aria-label={copy.close} onClick={() => dialog.current?.close()}>
            <X size={22} aria-hidden="true" />
          </button>
        </div>
        {open && <RoomEditor {...props} />}
        <p id={noteId} className={styles.note}>{copy.note}</p>
      </dialog>
    </>
  );
}

function RoomEditor({ imageUrl, productName, productSlug, market }: Props) {
  const copy = content[market];
  const fileInput = useRef<HTMLInputElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const productImage = useRef<HTMLImageElement>(null);
  const photoUrls = useRef({ current: "", pending: "" });
  const drag = useRef<{ id: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const [photo, setPhoto] = useState<HTMLImageElement | null>(null);
  const [productRatio, setProductRatio] = useState(0);
  const [productFailed, setProductFailed] = useState(false);
  const [placement, setPlacement] = useState(initialPlacement);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const photoRatio = photo ? photo.naturalWidth / photo.naturalHeight : 1;
  // Keep the default cutout within the stage even for a tall or narrow product.
  const productWidth = Math.min(0.6, 0.55 * productRatio / photoRatio) * placement.size / 100;

  useEffect(() => {
    const urls = photoUrls.current;
    return () => {
      URL.revokeObjectURL(urls.current);
      URL.revokeObjectURL(urls.pending);
      urls.current = "";
      urls.pending = "";
    };
  }, []);

  async function openPhoto(file: File) {
    const urls = photoUrls.current;
    URL.revokeObjectURL(urls.pending);
    urls.pending = "";
    setError("");
    if (file.size > photoSizeLimit) {
      setLoading(false);
      setError(copy.photoError);
      return;
    }

    const url = URL.createObjectURL(file);
    urls.pending = url;
    setLoading(true);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
      if (urls.pending !== url) return;
      URL.revokeObjectURL(urls.current);
      urls.current = url;
      setPhoto(image);
      setPlacement(initialPlacement);
    } catch {
      if (urls.pending !== url) return;
      URL.revokeObjectURL(url);
      setError(copy.photoError);
    } finally {
      if (urls.pending === url) {
        urls.pending = "";
        setLoading(false);
      }
    }
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, x: placement.x, y: placement.y };
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current;
    if (!stage.current || !start || event.pointerId !== start.id) return;
    const { width, height } = stage.current.getBoundingClientRect();
    const x = clamp(start.x + (event.clientX - start.startX) / width);
    const y = clamp(start.y + (event.clientY - start.startY) / height);
    setPlacement((current) => ({ ...current, x, y }));
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLButtonElement>) {
    const offsets: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const offset = offsets[event.key];
    if (!offset) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.05 : 0.01;
    setPlacement((current) => ({ ...current, x: clamp(current.x + offset[0] * step), y: clamp(current.y + offset[1] * step) }));
  }

  async function download() {
    const product = productImage.current;
    if (!photo || !product || !productRatio || saving) return;
    setSaving(true);
    setError("");
    try {
      const factor = Math.min(1, exportSizeLimit / Math.max(photo.naturalWidth, photo.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(photo.naturalWidth * factor));
      canvas.height = Math.max(1, Math.round(photo.naturalHeight * factor));
      const context = canvas.getContext("2d");
      if (!context) throw new Error();
      context.drawImage(photo, 0, 0, canvas.width, canvas.height);
      const width = canvas.width * productWidth;
      const height = width / productRatio;
      context.translate(placement.x * canvas.width, placement.y * canvas.height);
      context.rotate(placement.rotation * Math.PI / 180);
      context.drawImage(product, -width / 2, -height / 2, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error();
      // Closing the editor cancels a pending download.
      if (!fileInput.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${productSlug}-${market === "BR" ? "no-seu-comodo" : "in-your-room"}.png`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setError(copy.exportError);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.editor}>
      <div className={styles.upload}>
        <input ref={fileInput} type="file" accept="image/*" hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void openPhoto(file);
        }} />
        <button type="button" className={styles.secondary} disabled={saving} onClick={() => fileInput.current?.click()}>
          <ImagePlus size={18} aria-hidden="true" /> {photo ? copy.replace : copy.select}
        </button>
        <p className={styles.note}>{copy.privacy}</p>
      </div>
      {loading && <p className={styles.note} role="status">{copy.loading}</p>}
      {photo && (
        <>
          <div ref={stage} className={styles.stage} style={{
            width: `min(100%, ${50 * photoRatio}dvh, ${420 * photoRatio}px)`,
            aspectRatio: photoRatio,
          }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className={styles.photo} src={photo.src} alt={copy.photoAlt} draggable={false} />
            <button type="button" className={styles.overlay} aria-label={`${productName}. ${copy.position}`}
              style={{ left: `${placement.x * 100}%`, top: `${placement.y * 100}%`, width: `${productWidth * 100}%`, rotate: `${placement.rotation}deg` }}
              disabled={!productRatio}
              onPointerDown={startDrag} onPointerMove={moveDrag} onLostPointerCapture={() => { drag.current = null; }}
              onKeyDown={moveWithKeyboard}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img ref={productImage} src={imageUrl} crossOrigin="anonymous" alt="" draggable={false}
                onLoad={(event) => setProductRatio(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)}
                onError={() => setProductFailed(true)} />
            </button>
          </div>
          {!!productRatio && (
            <>
              <p className={styles.note}>{copy.drag}</p>
              <div className={styles.controls}>
                <label>{copy.size} <span>{placement.size}%</span>
                  <input type="range" min="35" max="245" value={placement.size} onChange={(event) => setPlacement({ ...placement, size: event.currentTarget.valueAsNumber })} />
                </label>
                <label>{copy.rotation} <span>{placement.rotation}°</span>
                  <input type="range" min="-180" max="180" value={placement.rotation} onChange={(event) => setPlacement({ ...placement, rotation: event.currentTarget.valueAsNumber })} />
                </label>
              </div>
              <div className={styles.actions}>
                <button type="button" className={styles.secondary} onClick={() => setPlacement(initialPlacement)}>{copy.reset}</button>
                <button type="button" className={styles.primary} disabled={loading || saving} onClick={() => void download()}>
                  <Download size={18} aria-hidden="true" /> {saving ? copy.saving : copy.download}
                </button>
              </div>
            </>
          )}
        </>
      )}
      {(error || productFailed) && <p className={styles.error} role="alert">{error || copy.productError}</p>}
    </div>
  );
}

function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}
