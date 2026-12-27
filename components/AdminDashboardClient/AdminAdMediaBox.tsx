"use client";

import React from "react";
import MultimediaCarousel from "@/components/MyAds/MultimediaCarousel";
import { parseMediaUrls } from "@/lib/utils/parsers";
import styles from "./adminStyles";

export function AdminAdMediaBox({ adMedia, adMediaType }: { adMedia: string; adMediaType?: string }) {
  const mediaUrls = parseMediaUrls(adMedia);
  if (mediaUrls.length === 0) {
    return <div className={styles.adminCls_1}>Text Only Ad</div>;
  }

  return (
    <div className={styles.adminCls_2}>
      <MultimediaCarousel rawMedia={adMedia} adMediaType={adMediaType} />
    </div>
  );
}

export default AdminAdMediaBox;
