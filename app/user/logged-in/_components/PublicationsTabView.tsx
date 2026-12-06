"use client";

import React from "react";
import myAdsStyles from "../../myads/page.module.css";
import styles from "../LoggedInClientContainer.module.css";

interface PublicationsTabViewProps {
  session: any;
  publicationSubTab: "ads" | "highlights";
  visitedSubTabs: Set<string>;
  onSwitchSubTab: (tab: "ads" | "highlights") => void;
  MyAdsComponent: React.ComponentType<{ session: any }>;
  MyNewsComponent: React.ComponentType<{ session: any }>;
}

export default function PublicationsTabView({
  session,
  publicationSubTab,
  visitedSubTabs,
  onSwitchSubTab,
  MyAdsComponent,
  MyNewsComponent,
}: PublicationsTabViewProps) {
  return (
    <div className={myAdsStyles.pageContainer}>
      <h1 className={myAdsStyles.pageTitle}>Publications</h1>

      <div
        className={myAdsStyles.switchContainer}
        role="tablist"
        aria-label="Publications View"
      >
        <div className={myAdsStyles.switchBar}>
          <button
            type="button"
            role="tab"
            aria-selected={publicationSubTab === "ads"}
            className={`${myAdsStyles.switchBtn} ${
              publicationSubTab === "ads" ? myAdsStyles.switchBtnActive : ""
            }`}
            onClick={() => onSwitchSubTab("ads")}
          >
            <span>Adverts</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={publicationSubTab === "highlights"}
            className={`${myAdsStyles.switchBtn} ${
              publicationSubTab === "highlights" ? myAdsStyles.switchBtnActive : ""
            }`}
            onClick={() => onSwitchSubTab("highlights")}
          >
            <span>Highlights</span>
          </button>
        </div>
      </div>

      <div
        className={
          publicationSubTab === "ads" ? styles.visibleBlock : styles.hiddenBlock
        }
      >
        {visitedSubTabs.has("ads") && (
          <section className={myAdsStyles.section}>
            <MyAdsComponent session={session} />
          </section>
        )}
      </div>

      <div
        className={
          publicationSubTab === "highlights" ? styles.visibleBlock : styles.hiddenBlock
        }
      >
        {visitedSubTabs.has("highlights") && (
          <section className={myAdsStyles.section}>
            <MyNewsComponent session={session} />
          </section>
        )}
      </div>
    </div>
  );
}
