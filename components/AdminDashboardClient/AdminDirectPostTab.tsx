"use client";

import React from "react";
import { Bell } from "lucide-react";
import styles from "./adminStyles";
import localStyles from "./AdminDirectPost.module.css";
import { DirectAdForm } from "./directPost/DirectAdForm";
import { DirectHighlightForm } from "./directPost/DirectHighlightForm";
import type {
  AdminDirectPostTabProps,
  DirectAdFormState,
  DirectHighlightFormState,
} from "./directPost/types";

export type {
  AdminDirectPostTabProps,
  DirectAdFormState,
  DirectHighlightFormState,
};

export default function AdminDirectPostTab({
  adForm,
  setAdForm,
  adFormFiles,
  setAdFormFiles,
  adLogoFile,
  setAdLogoFile,
  highlightForm,
  setHighlightForm,
  highlightFormFile,
  setHighlightFormFile,
  highlightLogoFile,
  setHighlightLogoFile,
  industriesList,
  interestsList,
  toggleIndustryFormSelection,
  toggleInterestFormSelection,
  handlePostAdDirect,
  handlePostHighlightDirect,
  onJumpToNotifications,
  uploading,
}: AdminDirectPostTabProps) {
  return (
    <div className={`${styles.directPostPageStack} ${localStyles.directPostRoot}`}>
      {/* Top Quick Banner & 500M+ Broadcast Shortcut */}
      <div className={styles.directPostTopBanner}>
        <div>
          <h1 className={`${styles.sectionTitle} ${localStyles.bannerTitle}`}>
            Direct Platform Publishing (Free • Instant Feed Sync)
          </h1>
          <p className={`${styles.sectionSubtitle} ${localStyles.bannerSubtitle}`}>
            Publish zero-budget Plain Announcements, Branded Platform Ads (with Custom Brand, Logo &amp; Polls), or Free Highlights straight to the live Feed without payment.
          </p>
        </div>
        {onJumpToNotifications && (
          <button
            type="button"
            onClick={onJumpToNotifications}
            className={styles.directPostNotifShortcutBtn}
          >
            <Bell size={15} />
            <span>Broadcast Notification (500M+ O(1))</span>
          </button>
        )}
      </div>

      <div className={styles.adminCls_54}>
        <DirectAdForm
          adForm={adForm}
          setAdForm={setAdForm}
          adFormFiles={adFormFiles}
          setAdFormFiles={setAdFormFiles}
          adLogoFile={adLogoFile}
          setAdLogoFile={setAdLogoFile}
          industriesList={industriesList}
          interestsList={interestsList}
          toggleIndustryFormSelection={toggleIndustryFormSelection}
          toggleInterestFormSelection={toggleInterestFormSelection}
          handlePostAdDirect={handlePostAdDirect}
          uploading={uploading}
        />

        <DirectHighlightForm
          highlightForm={highlightForm}
          setHighlightForm={setHighlightForm}
          highlightFormFile={highlightFormFile}
          setHighlightFormFile={setHighlightFormFile}
          highlightLogoFile={highlightLogoFile}
          setHighlightLogoFile={setHighlightLogoFile}
          interestsList={interestsList}
          handlePostHighlightDirect={handlePostHighlightDirect}
          uploading={uploading}
        />
      </div>
    </div>
  );
}
