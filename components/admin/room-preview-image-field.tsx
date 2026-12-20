"use client";

import { useRef, useState } from "react";
import { upload } from "@vercel/blob/client";
import { Upload } from "lucide-react";
import {
  PRODUCT_IMAGE_ACCEPT_ATTRIBUTE,
  PRODUCT_IMAGE_MAX_FILE_SIZE_BYTES,
  PRODUCT_IMAGE_MULTIPART_THRESHOLD_BYTES,
  PRODUCT_IMAGE_UPLOAD_ENDPOINT,
  formatProductImageBytes,
  isAcceptedProductImageType,
  isRoomPreviewImageUrl,
  productImageBlobPathname,
} from "@/lib/product-image-upload";

export function RoomPreviewImageField({ initialImage = null }: { initialImage?: string | null }) {
  const [image, setImage] = useState(initialImage ?? "");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const imageUrl = image.trim();

  async function uploadImage(file: File) {
    setError("");
    if (!isAcceptedProductImageType(file.type) || file.size > PRODUCT_IMAGE_MAX_FILE_SIZE_BYTES) {
      setError(`Selecione um JPG, PNG ou WebP de até ${formatProductImageBytes(PRODUCT_IMAGE_MAX_FILE_SIZE_BYTES)}.`);
      return;
    }

    setUploading(true);
    urlInput.current?.setCustomValidity("Aguarde o envio da imagem antes de salvar o produto.");
    try {
      const blob = await upload(productImageBlobPathname(file.name), file, {
        access: "public",
        contentType: file.type,
        handleUploadUrl: PRODUCT_IMAGE_UPLOAD_ENDPOINT,
        multipart: file.size > PRODUCT_IMAGE_MULTIPART_THRESHOLD_BYTES,
      });
      setImage(blob.url);
    } catch {
      setError("Não foi possível enviar a imagem. Tente novamente.");
    } finally {
      urlInput.current?.setCustomValidity("");
      setUploading(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <label className="admin-field">
        Imagem para visualização no cômodo (opcional)
        <input
          ref={urlInput}
          name="roomPreviewImage"
          value={image}
          maxLength={2048}
          placeholder="URL do storage público ou caminho /images/…"
          onChange={(event) => {
            if (uploading) return;
            setImage(event.target.value);
            setError("");
          }}
        />
      </label>
      <p className="text-sm text-muted">Prefira um recorte PNG ou WebP com fundo transparente. A imagem vale para todos os mercados e variantes do produto.</p>
      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={fileInput}
          type="file"
          accept={PRODUCT_IMAGE_ACCEPT_ATTRIBUTE}
          hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void uploadImage(file);
          }}
        />
        <button type="button" className="button-secondary" disabled={uploading} onClick={() => fileInput.current?.click()}>
          <Upload size={17} aria-hidden="true" /> {uploading ? "Enviando…" : "Enviar imagem do cômodo"}
        </button>
        {image && <button type="button" className="button-secondary" disabled={uploading} onClick={() => { setImage(""); setError(""); }}>Remover imagem do cômodo</button>}
      </div>
      {imageUrl && isRoomPreviewImageUrl(imageUrl) && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={imageUrl} crossOrigin="anonymous" alt="Prévia do recorte do produto" className="h-24 w-40 rounded border border-border bg-surface object-contain" />
      )}
      {imageUrl && !isRoomPreviewImageUrl(imageUrl) && <p className="text-sm text-red-700">Use um caminho local ou uma URL do storage público da NOMA.</p>}
      {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
    </div>
  );
}
