"use client";

import { useEffect, useRef } from "react";
import styles from "./noma-home.module.css";

const DESKTOP_VIDEO_URL = "/videos/videonoma-banner.mp4";
const HDR_VIDEO_URL = "/videos/videonoma-banner-hdr.mp4";
const MOBILE_VIDEO_URL = "/videos/videonoma-banner-mobile.mp4";

export function ProductVideoBanner({ placement }: { placement: "desktop" | "mobile" }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const placementClass = placement === "desktop" ? styles.productVideoDesktop : styles.productVideoMobile;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let nearViewport = false;
    const useMobileVideo = window.matchMedia("(max-width: 900px)").matches;

    const useCompatibleFallback = () => {
      if (!video.src.endsWith(HDR_VIDEO_URL)) return;
      video.src = DESKTOP_VIDEO_URL;
      video.load();
      if (nearViewport && !document.hidden) void video.play().catch(() => {});
    };

    const syncPlayback = () => {
      if (!nearViewport || document.hidden) {
        video.pause();
        return;
      }

      if (!video.src) {
        if (useMobileVideo) video.src = MOBILE_VIDEO_URL;
        else if (video.canPlayType('video/mp4; codecs="hvc1"')) video.src = HDR_VIDEO_URL;
        else video.src = DESKTOP_VIDEO_URL;
        video.load();
      }
      void video.play().catch(() => {});
    };

    video.addEventListener("error", useCompatibleFallback);

    if (!("IntersectionObserver" in window)) {
      nearViewport = true;
      syncPlayback();
      return () => {
        video.removeEventListener("error", useCompatibleFallback);
        video.pause();
      };
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        nearViewport = entry.isIntersecting;
        syncPlayback();
      },
      { rootMargin: "600px 0px" },
    );

    observer.observe(video);
    document.addEventListener("visibilitychange", syncPlayback);

    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", syncPlayback);
      video.removeEventListener("error", useCompatibleFallback);
      video.pause();
    };
  }, []);

  return (
    <div className={`${styles.productVideoBanner} ${placementClass}`}>
      <video
        ref={videoRef}
        autoPlay
        loop
        muted
        playsInline
        preload="none"
        aria-hidden="true"
        tabIndex={-1}
      />
    </div>
  );
}
