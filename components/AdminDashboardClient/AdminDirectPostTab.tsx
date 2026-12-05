"use client";

import React from "react";
import {
  Megaphone,
  Sparkles,
  Plus,
  Trash2,
  BarChart3,
  Bell,
  Upload,
  X,
} from "lucide-react";
import styles from "./page.module.css";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { ADMIN_BEHAVIORAL_SEGMENTS } from "@/lib/targeting/behavioralSegmentDefs";

function BehavioralTargetingSection({
  title,
  selectedSegments,
  onToggleSegment,
  onClearAll,
  targetUserEmails,
  onChangeTargetUserEmails,
}: {
  title: string;
  selectedSegments: string[];
  onToggleSegment: (segmentId: string) => void;
  onClearAll: () => void;
  targetUserEmails: string;
  onChangeTargetUserEmails: (val: string) => void;
}) {
  const activeCount =
    selectedSegments.length + (targetUserEmails.trim() ? 1 : 0);

  return (
    <div className={styles.directBrandSectionBox}>
      <div className={styles.directSubSectionHeader}>
        <div>
          <strong>{title}</strong>
          <span style={{ display: "block", fontSize: "0.75rem" }}>
            Optional O(1) cohort filter — leave empty to broadcast to everyone matching standard category/geo rules
          </span>
        </div>
        {activeCount > 0 && (
          <button
            type="button"
            onClick={onClearAll}
            className={styles.clearInlineBtn}
          >
            <X size={12} /> Clear ({selectedSegments.length} segments)
          </button>
        )}
      </div>

      <div className={styles.optionsGrid} style={{ maxHeight: 220, marginTop: 8 }}>
        {ADMIN_BEHAVIORAL_SEGMENTS.map((seg) => {
          const checked = selectedSegments.includes(seg.id);
          return (
            <label
              key={seg.id}
              className={styles.optionLabel}
              title={seg.description}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onToggleSegment(seg.id)}
              />
              <span>{seg.label}</span>
            </label>
          );
        })}
      </div>

      <div className={styles.formGroup} style={{ marginTop: 10, marginBottom: 0 }}>
        <label className={styles.formLabel}>
          Specific Target Account Emails (Optional — comma or newline separated, max 500)
        </label>
        <textarea
          rows={2}
          placeholder="e.g. buyer1@example.com, advertiser@brand.com"
          value={targetUserEmails}
          onChange={(e) => onChangeTargetUserEmails(e.target.value)}
          className={styles.textareaField}
        />
      </div>
    </div>
  );
}

export interface DirectAdFormState {
  postStyle: "plain" | "branded";
  customBrandName: string;
  customLogoUrl: string;
  adType: string;
  industry: string[];
  interest: string[];
  impressions: number;
  campaignDays: number;
  userFrequencyCap: number;
  country: string;
  state: string;
  gender: string;
  employmentStatus: string;
  adMediaType: string;
  adContent: string;
  actionPhone: string;
  actionWhatsapp: string;
  actionWebsite: string;
  actionEmail: string;
  actionIos: string;
  actionAndroid: string;
  actionWatchNow: string;
  enableReadMore: boolean;
  productName: string;
  productPrice: string;
  productCtaType: string;
  productCtaLink: string;
  enablePoll: boolean;
  pollQuestion: string;
  pollOptions: string[];
  costPerImpression: number;
  userEmail: string;
  targetBehaviorSegments: string[];
  targetUserEmails: string;
}

export interface DirectHighlightFormState {
  postStyle: "plain" | "branded";
  customBrandName: string;
  customLogoUrl: string;
  title: string;
  content: string;
  interest: string;
  country: string;
  campaignDays: number;
  userEmail: string;
  targetBehaviorSegments: string[];
  targetUserEmails: string;
}

interface AdminDirectPostTabProps {
  adForm: DirectAdFormState;
  setAdForm: React.Dispatch<React.SetStateAction<DirectAdFormState>>;
  adFormFiles: File[];
  setAdFormFiles: React.Dispatch<React.SetStateAction<File[]>>;
  adLogoFile: File | null;
  setAdLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  highlightForm: DirectHighlightFormState;
  setHighlightForm: React.Dispatch<React.SetStateAction<DirectHighlightFormState>>;
  highlightFormFile: File | null;
  setHighlightFormFile: (file: File | null) => void;
  highlightLogoFile: File | null;
  setHighlightLogoFile: React.Dispatch<React.SetStateAction<File | null>>;
  industriesList: string[];
  interestsList: string[];
  toggleIndustryFormSelection: (item: string) => void;
  toggleInterestFormSelection: (item: string) => void;
  handlePostAdDirect: (e: React.FormEvent) => void;
  handlePostHighlightDirect: (e: React.FormEvent) => void;
  onJumpToNotifications?: () => void;
  uploading: boolean;
}

const MIN_POLL_OPTIONS = 2;
const MAX_POLL_OPTIONS = 5;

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
  const isPlainAd = adForm.postStyle === "plain";
  const isPlainHighlight = highlightForm.postStyle === "plain";

  const adLogoPreviewUrl = React.useMemo(() => {
    if (adLogoFile) return URL.createObjectURL(adLogoFile);
    return adForm.customLogoUrl.trim() || null;
  }, [adLogoFile, adForm.customLogoUrl]);

  const highlightLogoPreviewUrl = React.useMemo(() => {
    if (highlightLogoFile) return URL.createObjectURL(highlightLogoFile);
    return highlightForm.customLogoUrl.trim() || null;
  }, [highlightLogoFile, highlightForm.customLogoUrl]);

  React.useEffect(() => {
    return () => {
      if (adLogoPreviewUrl && adLogoPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(adLogoPreviewUrl);
      }
    };
  }, [adLogoPreviewUrl]);

  React.useEffect(() => {
    return () => {
      if (highlightLogoPreviewUrl && highlightLogoPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(highlightLogoPreviewUrl);
      }
    };
  }, [highlightLogoPreviewUrl]);

  const handlePollOptionChange = (idx: number, val: string) => {
    const next = [...adForm.pollOptions];
    next[idx] = val;
    setAdForm({ ...adForm, pollOptions: next });
  };

  const handleAddPollOption = () => {
    if (adForm.pollOptions.length >= MAX_POLL_OPTIONS) return;
    setAdForm({ ...adForm, pollOptions: [...adForm.pollOptions, ""] });
  };

  const handleRemovePollOption = (idx: number) => {
    if (adForm.pollOptions.length <= MIN_POLL_OPTIONS) return;
    setAdForm({
      ...adForm,
      pollOptions: adForm.pollOptions.filter((_, i) => i !== idx),
    });
  };

  return (
    <div className={styles.directPostPageStack}>
      {/* Top Quick Banner & 500M+ Broadcast Shortcut */}
      <div className={styles.directPostTopBanner}>
        <div>
          <h1 className={styles.sectionTitle} style={{ marginBottom: "0.25rem" }}>
            Direct Platform Publishing (Free • Instant Feed Sync)
          </h1>
          <p className={styles.sectionSubtitle} style={{ margin: 0 }}>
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
        {/* Direct Ad Form */}
        <form onSubmit={handlePostAdDirect} className={`${styles.form} ${styles.adminCls_55}`}>
          <h2 className={styles.adminCls_56}>
            <Megaphone size={18} color="var(--primary)" />
            <span>Publish Free Direct Feed Post / Ad</span>
          </h2>
          <p className={styles.adminCls_57}>
            Publishes immediately to <code>addsactive</code> with ₦0 budget, zero earn/verification activity, and instant L1+Redis feed cache invalidation.
          </p>

          {/* Post Style Selector */}
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Post Style Mode</label>
            <div className={styles.postStyleSelectorGrid}>
              <button
                type="button"
                onClick={() => setAdForm({ ...adForm, postStyle: "plain" })}
                className={`${styles.postStyleCardBtn} ${
                  isPlainAd ? styles.postStyleCardBtnActive : ""
                }`}
              >
                <div className={styles.postStyleCardTitleRow}>
                  <Megaphone size={15} />
                  <strong>Plain Announcement</strong>
                </div>
                <span className={styles.postStyleCardDesc}>
                  Zero CTAs, no logo, no username, no &ldquo;Ad&rdquo; badge, no 3-dots menu, no earn bar.
                </span>
              </button>

              <button
                type="button"
                onClick={() => setAdForm({ ...adForm, postStyle: "branded" })}
                className={`${styles.postStyleCardBtn} ${
                  !isPlainAd ? styles.postStyleCardBtnActive : ""
                }`}
              >
                <div className={styles.postStyleCardTitleRow}>
                  <Sparkles size={15} />
                  <strong>Branded Platform Ad</strong>
                </div>
                <span className={styles.postStyleCardDesc}>
                  Custom Brand Name &amp; Logo, full CTAs, links &amp; interactive Poll (2–5 options), no earn bar.
                </span>
              </button>
            </div>
          </div>

          <div className={styles.directStyleNoticeBanner}>
            {isPlainAd ? (
              <span>
                <strong>Plain Announcement active:</strong> CTA links, poll options, custom brand name, and custom logo are stripped automatically so viewers see a clean announcement card.
              </span>
            ) : (
              <span>
                <strong>Branded Platform Ad active:</strong> Renders like a standard Feed ad card using your custom brand &amp; logo with all CTAs/links/polls enabled and ₦0 verification payout.
              </span>
            )}
          </div>

          {/* Branded Identity Section */}
          {!isPlainAd && (
            <div className={styles.directBrandSectionBox}>
              <div className={styles.directSubSectionHeader}>
                <strong>Custom Brand Identity</strong>
                <span>Displayed on Feed card (no @ prefix)</span>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Custom Brand Name</label>
                <input
                  type="text"
                  maxLength={60}
                  placeholder="e.g. Paayh Official or Partner Brand"
                  value={adForm.customBrandName}
                  onChange={(e) =>
                    setAdForm({ ...adForm, customBrandName: e.target.value })
                  }
                  className={styles.inputField}
                />
              </div>

              <div className={styles.gridTwoCol}>
                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Upload Custom Logo (CDN)</label>
                  <label className={styles.logoUploadTrigger}>
                    <Upload size={14} />
                    <span>{adLogoFile ? adLogoFile.name : "Choose Logo Image..."}</span>
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const file = e.target.files?.[0] || null;
                        setAdLogoFile(file);
                      }}
                    />
                  </label>
                  {adLogoFile && (
                    <button
                      type="button"
                      onClick={() => setAdLogoFile(null)}
                      className={styles.clearInlineBtn}
                    >
                      <X size={12} /> Clear file
                    </button>
                  )}
                </div>

                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Or Paste Logo URL</label>
                  <input
                    type="text"
                    placeholder="https://..."
                    value={adForm.customLogoUrl}
                    onChange={(e) =>
                      setAdForm({ ...adForm, customLogoUrl: e.target.value })
                    }
                    className={styles.inputField}
                  />
                </div>
              </div>

              {adLogoPreviewUrl && (
                <div className={styles.brandPreviewRow}>
                  <img
                    src={adLogoPreviewUrl}
                    alt="Custom logo preview"
                    className={styles.adminBrandLogoThumb}
                  />
                  <span className={styles.adminBrandNameText}>
                    {adForm.customBrandName.trim().replace(/^@+/, "") || "Custom Brand Preview"}
                  </span>
                </div>
              )}
            </div>
          )}

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Publisher / Audit Email</label>
            <input
              type="email"
              required
              value={adForm.userEmail}
              onChange={(e) => setAdForm({ ...adForm, userEmail: e.target.value })}
              className={styles.inputField}
            />
          </div>

          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Ad Category Type</label>
              <select
                value={adForm.adType}
                onChange={(e) => setAdForm({ ...adForm, adType: e.target.value })}
                className={styles.selectField}
              >
                <option value="business">Business</option>
                <option value="product_sales">Product Sales</option>
                <option value="creators_and_artist">Creators and Artist</option>
                <option value="individual">Individual</option>
                <option value="politics">Politics</option>
                <option value="government">Government</option>
              </select>
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Media Type</label>
              <select
                value={adForm.adMediaType}
                onChange={(e) => {
                  setAdForm({ ...adForm, adMediaType: e.target.value });
                  setAdFormFiles([]);
                }}
                className={styles.selectField}
              >
                <option value="text">Text Only</option>
                <option value="image">Image(s) (Up to 4)</option>
                <option value="video">Video Only (Max 1)</option>
                <option value="mixed">Mixed (Up to 3 Images + 1 Video)</option>
              </select>
            </div>
          </div>

          {adForm.adMediaType !== "text" && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Select Creative Files</label>
              <input
                type="file"
                required
                multiple={adForm.adMediaType !== "video"}
                accept={
                  adForm.adMediaType === "video"
                    ? "video/*"
                    : adForm.adMediaType === "image"
                    ? "image/*"
                    : "image/*,video/*"
                }
                onChange={(e) => {
                  const files = e.target.files;
                  if (!files) return;
                  const fileArray = Array.from(files);

                  const images = fileArray.filter((f) => f.type.startsWith("image/"));
                  const videos = fileArray.filter((f) => f.type.startsWith("video/"));

                  if (adForm.adMediaType === "image") {
                    if (videos.length > 0) {
                      showAppleAlert("Only images are allowed for this type.", "warning");
                      e.target.value = "";
                      return;
                    }
                    if (images.length > 4) {
                      showAppleAlert("You can select up to 4 images only.", "warning");
                      e.target.value = "";
                      return;
                    }
                  } else if (adForm.adMediaType === "video") {
                    if (images.length > 0) {
                      showAppleAlert("Only videos are allowed for this type.", "warning");
                      e.target.value = "";
                      return;
                    }
                    if (videos.length > 1) {
                      showAppleAlert("You can select only 1 video.", "warning");
                      e.target.value = "";
                      return;
                    }
                  } else if (adForm.adMediaType === "mixed") {
                    if (videos.length > 1) {
                      showAppleAlert("You can select at most 1 video.", "warning");
                      e.target.value = "";
                      return;
                    }
                    if (images.length > 3) {
                      showAppleAlert("You can select at most 3 images.", "warning");
                      e.target.value = "";
                      return;
                    }
                    if (images.length + videos.length > 4) {
                      showAppleAlert("Total number of files cannot exceed 4.", "warning");
                      e.target.value = "";
                      return;
                    }
                  }

                  setAdFormFiles(fileArray);
                }}
                className={styles.adminCls_58}
              />
              {adFormFiles.length > 0 && (
                <div className={styles.adminCls_59}>
                  Selected: {adFormFiles.map((f) => f.name).join(", ")}
                </div>
              )}
            </div>
          )}

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>
              Targeting Industry (Optional — leave empty for broad reach)
            </label>
            <div className={styles.optionsGrid}>
              {industriesList.map((ind) => (
                <label key={ind} className={styles.optionLabel}>
                  <input
                    type="checkbox"
                    checked={adForm.industry.includes(ind)}
                    onChange={() => toggleIndustryFormSelection(ind)}
                  />
                  <span>{ind}</span>
                </label>
              ))}
            </div>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>
              Targeting Interests (Optional — leave empty for broad reach)
            </label>
            <div className={styles.optionsGrid}>
              {interestsList.map((int) => (
                <label key={int} className={styles.optionLabel}>
                  <input
                    type="checkbox"
                    checked={adForm.interest.includes(int)}
                    onChange={() => toggleInterestFormSelection(int)}
                  />
                  <span>{int}</span>
                </label>
              ))}
            </div>
          </div>

          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Target Impressions</label>
              <input
                type="number"
                required
                min="10"
                value={adForm.impressions}
                onChange={(e) =>
                  setAdForm({ ...adForm, impressions: parseInt(e.target.value, 10) || 0 })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Campaign Days</label>
              <input
                type="number"
                required
                min="1"
                max="365"
                value={adForm.campaignDays}
                onChange={(e) =>
                  setAdForm({ ...adForm, campaignDays: parseInt(e.target.value, 10) || 1 })
                }
                className={styles.inputField}
              />
            </div>
          </div>

          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Frequency Cap (Views per User)</label>
              <select
                value={adForm.userFrequencyCap}
                onChange={(e) =>
                  setAdForm({ ...adForm, userFrequencyCap: parseInt(e.target.value, 10) || 1 })
                }
                className={styles.selectField}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((val) => (
                  <option key={val} value={val}>
                    {val} view(s)
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Cost / Budget (₦)</label>
              <input
                type="text"
                disabled
                value="₦0 (Free Admin Direct Post)"
                className={`${styles.inputField} ${styles.adminCls_60}`}
              />
            </div>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>
              {isPlainAd ? "Announcement Copy" : "Ad Copy / Caption"}
            </label>
            <textarea
              required
              rows={4}
              placeholder={
                isPlainAd
                  ? "Write your platform announcement..."
                  : "Write your branded ad copy..."
              }
              value={adForm.adContent}
              onChange={(e) => setAdForm({ ...adForm, adContent: e.target.value })}
              className={styles.textareaField}
            />
          </div>

          {/* Branded CTAs, Product Sales & Interactive Poll Builder */}
          {!isPlainAd && (
            <>
              {adForm.adType === "product_sales" && (
                <div className={styles.directBrandSectionBox}>
                  <div className={styles.directSubSectionHeader}>
                    <strong>Product Sales Details</strong>
                    <span>Shown as product showcase CTA</span>
                  </div>
                  <div className={styles.gridTwoCol}>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel}>Product Name</label>
                      <input
                        type="text"
                        maxLength={80}
                        placeholder="e.g. Paayh Merch Pack"
                        value={adForm.productName}
                        onChange={(e) =>
                          setAdForm({ ...adForm, productName: e.target.value })
                        }
                        className={styles.inputField}
                      />
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel}>Price (₦)</label>
                      <input
                        type="text"
                        placeholder="e.g. 15000"
                        value={adForm.productPrice}
                        onChange={(e) =>
                          setAdForm({ ...adForm, productPrice: e.target.value })
                        }
                        className={styles.inputField}
                      />
                    </div>
                  </div>
                  <div className={styles.gridTwoCol}>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel}>Product CTA Label</label>
                      <select
                        value={adForm.productCtaType}
                        onChange={(e) =>
                          setAdForm({ ...adForm, productCtaType: e.target.value })
                        }
                        className={styles.selectField}
                      >
                        <option value="buy_now">Buy Now</option>
                        <option value="shop_now">Shop Now</option>
                        <option value="order_now">Order Now</option>
                        <option value="learn_more">Learn More</option>
                      </select>
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel}>Product Checkout Link</label>
                      <input
                        type="url"
                        placeholder="https://..."
                        value={adForm.productCtaLink}
                        onChange={(e) =>
                          setAdForm({ ...adForm, productCtaLink: e.target.value })
                        }
                        className={styles.inputField}
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className={styles.directBrandSectionBox}>
                <div className={styles.directSubSectionHeader}>
                  <strong>Interactive CTA Links (Optional)</strong>
                  <span>All CTAs permitted on Admin Branded Ads</span>
                </div>

                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Phone CTA</label>
                    <input
                      type="text"
                      placeholder="+234..."
                      value={adForm.actionPhone}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionPhone: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>WhatsApp CTA</label>
                    <input
                      type="text"
                      placeholder="+234..."
                      value={adForm.actionWhatsapp}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionWhatsapp: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>
                </div>

                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Website Link</label>
                    <input
                      type="text"
                      placeholder="https://..."
                      value={adForm.actionWebsite}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionWebsite: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Email CTA</label>
                    <input
                      type="email"
                      placeholder="hello@paayh.com"
                      value={adForm.actionEmail}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionEmail: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>
                </div>

                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>iOS App Store Link</label>
                    <input
                      type="text"
                      placeholder="https://apps.apple.com/..."
                      value={adForm.actionIos}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionIos: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Android Play Store Link</label>
                    <input
                      type="text"
                      placeholder="https://play.google.com/..."
                      value={adForm.actionAndroid}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionAndroid: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>
                </div>

                <div className={styles.gridTwoCol}>
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Watch Now Video Link</label>
                    <input
                      type="text"
                      placeholder="https://..."
                      value={adForm.actionWatchNow}
                      onChange={(e) =>
                        setAdForm({ ...adForm, actionWatchNow: e.target.value })
                      }
                      className={styles.inputField}
                    />
                  </div>

                  <div className={styles.formGroup} style={{ justifyContent: "flex-end" }}>
                    <label className={styles.optionLabel} style={{ padding: "0.65rem 0.85rem" }}>
                      <input
                        type="checkbox"
                        checked={adForm.enableReadMore}
                        onChange={(e) =>
                          setAdForm({ ...adForm, enableReadMore: e.target.checked })
                        }
                      />
                      <span>Enable &ldquo;Read More&rdquo; Long-Form Expansion</span>
                    </label>
                  </div>
                </div>
              </div>

              {/* Interactive Poll CTA Builder */}
              <div className={styles.directBrandSectionBox}>
                <div className={styles.directSubSectionHeader}>
                  <label className={styles.pollToggleLabel}>
                    <input
                      type="checkbox"
                      checked={adForm.enablePoll}
                      onChange={(e) =>
                        setAdForm({ ...adForm, enablePoll: e.target.checked })
                      }
                    />
                    <BarChart3 size={15} color="var(--primary)" />
                    <strong>Attach Interactive Audience Poll (2–5 Options)</strong>
                  </label>
                  <span>Live % bars + `clicks_poll` tracking</span>
                </div>

                {adForm.enablePoll && (
                  <div className={styles.pollBuilderFields}>
                    <div className={styles.formGroup}>
                      <div className={styles.labelWithCounter}>
                        <label className={styles.formLabel}>Poll Question</label>
                        <span>{adForm.pollQuestion.length}/180</span>
                      </div>
                      <input
                        type="text"
                        required
                        minLength={3}
                        maxLength={180}
                        placeholder="e.g. Which feature should Paayh ship next?"
                        value={adForm.pollQuestion}
                        onChange={(e) =>
                          setAdForm({ ...adForm, pollQuestion: e.target.value })
                        }
                        className={styles.inputField}
                      />
                    </div>

                    <div className={styles.formGroup}>
                      <div className={styles.labelWithCounter}>
                        <label className={styles.formLabel}>
                          Poll Options ({adForm.pollOptions.length}/{MAX_POLL_OPTIONS})
                        </label>
                        {adForm.pollOptions.length < MAX_POLL_OPTIONS ? (
                          <button
                            type="button"
                            onClick={handleAddPollOption}
                            className={styles.pollAddOptionBtn}
                          >
                            <Plus size={13} /> Add Option
                          </button>
                        ) : (
                          <span className={styles.pollMaxReachedTag}>Max 5 options</span>
                        )}
                      </div>

                      <div className={styles.pollOptionsEditStack}>
                        {adForm.pollOptions.map((opt, idx) => (
                          <div key={idx} className={styles.pollOptionInputRow}>
                            <input
                              type="text"
                              required
                              maxLength={80}
                              placeholder={`Option ${idx + 1}`}
                              value={opt}
                              onChange={(e) => handlePollOptionChange(idx, e.target.value)}
                              className={styles.inputField}
                            />
                            {adForm.pollOptions.length > MIN_POLL_OPTIONS && (
                              <button
                                type="button"
                                onClick={() => handleRemovePollOption(idx)}
                                className={styles.pollRemoveOptionBtn}
                                title="Remove option"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          <BehavioralTargetingSection
            title="Behavioral & Advertiser Targeting (Optional)"
            selectedSegments={adForm.targetBehaviorSegments || []}
            onToggleSegment={(segId) =>
              setAdForm((prev) => {
                const list = prev.targetBehaviorSegments || [];
                return {
                  ...prev,
                  targetBehaviorSegments: list.includes(segId)
                    ? list.filter((s) => s !== segId)
                    : [...list, segId],
                };
              })
            }
            onClearAll={() =>
              setAdForm((prev) => ({
                ...prev,
                targetBehaviorSegments: [],
                targetUserEmails: "",
              }))
            }
            targetUserEmails={adForm.targetUserEmails || ""}
            onChangeTargetUserEmails={(val) =>
              setAdForm((prev) => ({ ...prev, targetUserEmails: val }))
            }
          />

          <button type="submit" disabled={uploading} className={styles.btnSubmit}>
            {uploading
              ? "Uploading assets & publishing..."
              : isPlainAd
                ? "Publish Plain Announcement (Free)"
                : "Publish Branded Platform Ad (Free)"}
          </button>
        </form>

        {/* Direct Free Highlight Form */}
        <form onSubmit={handlePostHighlightDirect} className={`${styles.form} ${styles.adminCls_61}`}>
          <h2 className={styles.adminCls_56}>
            <Sparkles size={18} color="#f59e0b" />
            <span>Publish Free Direct Highlight</span>
          </h2>
          <p className={styles.adminCls_57}>
            Publishes straight to <code>newsactive</code> with ₦0 payment and instant O(1) highlights pool invalidation.
          </p>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Highlight Style Mode</label>
            <div className={styles.postStyleSelectorGrid}>
              <button
                type="button"
                onClick={() =>
                  setHighlightForm({ ...highlightForm, postStyle: "plain" })
                }
                className={`${styles.postStyleCardBtn} ${
                  isPlainHighlight ? styles.postStyleCardBtnActive : ""
                }`}
              >
                <div className={styles.postStyleCardTitleRow}>
                  <Megaphone size={15} />
                  <strong>Plain Highlight</strong>
                </div>
                <span className={styles.postStyleCardDesc}>
                  Clean editorial story with no custom sponsor branding.
                </span>
              </button>

              <button
                type="button"
                onClick={() =>
                  setHighlightForm({ ...highlightForm, postStyle: "branded" })
                }
                className={`${styles.postStyleCardBtn} ${
                  !isPlainHighlight ? styles.postStyleCardBtnActive : ""
                }`}
              >
                <div className={styles.postStyleCardTitleRow}>
                  <Sparkles size={15} />
                  <strong>Branded Highlight</strong>
                </div>
                <span className={styles.postStyleCardDesc}>
                  Includes optional Custom Brand Name &amp; Custom Logo.
                </span>
              </button>
            </div>
          </div>

          {!isPlainHighlight && (
            <div className={styles.directBrandSectionBox}>
              <div className={styles.directSubSectionHeader}>
                <strong>Optional Highlight Brand Identity</strong>
                <span>₦0 Free Admin Highlight</span>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Custom Brand Name (Optional)</label>
                <input
                  type="text"
                  maxLength={60}
                  placeholder="e.g. Paayh Spotlight"
                  value={highlightForm.customBrandName}
                  onChange={(e) =>
                    setHighlightForm({
                      ...highlightForm,
                      customBrandName: e.target.value,
                    })
                  }
                  className={styles.inputField}
                />
              </div>

              <div className={styles.gridTwoCol}>
                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Upload Brand Logo</label>
                  <label className={styles.logoUploadTrigger}>
                    <Upload size={14} />
                    <span>
                      {highlightLogoFile ? highlightLogoFile.name : "Choose Logo..."}
                    </span>
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const file = e.target.files?.[0] || null;
                        setHighlightLogoFile(file);
                      }}
                    />
                  </label>
                  {highlightLogoFile && (
                    <button
                      type="button"
                      onClick={() => setHighlightLogoFile(null)}
                      className={styles.clearInlineBtn}
                    >
                      <X size={12} /> Clear file
                    </button>
                  )}
                </div>

                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Or Logo URL</label>
                  <input
                    type="text"
                    placeholder="https://..."
                    value={highlightForm.customLogoUrl}
                    onChange={(e) =>
                      setHighlightForm({
                        ...highlightForm,
                        customLogoUrl: e.target.value,
                      })
                    }
                    className={styles.inputField}
                  />
                </div>
              </div>

              {highlightLogoPreviewUrl && (
                <div className={styles.brandPreviewRow}>
                  <img
                    src={highlightLogoPreviewUrl}
                    alt="Highlight brand logo preview"
                    className={styles.adminBrandLogoThumb}
                  />
                  <span className={styles.adminBrandNameText}>
                    {highlightForm.customBrandName.trim().replace(/^@+/, "") ||
                      "Highlight Brand Preview"}
                  </span>
                </div>
              )}
            </div>
          )}

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Publisher / Audit Email</label>
            <input
              type="email"
              required
              value={highlightForm.userEmail}
              onChange={(e) =>
                setHighlightForm({ ...highlightForm, userEmail: e.target.value })
              }
              className={styles.inputField}
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Highlight Title</label>
            <input
              type="text"
              required
              maxLength={150}
              placeholder="Enter highlight headline..."
              value={highlightForm.title}
              onChange={(e) =>
                setHighlightForm({ ...highlightForm, title: e.target.value })
              }
              className={styles.inputField}
            />
          </div>

          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Category Interest</label>
              <select
                value={highlightForm.interest}
                onChange={(e) =>
                  setHighlightForm({ ...highlightForm, interest: e.target.value })
                }
                className={styles.selectField}
              >
                {interestsList.map((int) => (
                  <option key={int} value={int}>
                    {int}
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Duration (Days)</label>
              <input
                type="number"
                required
                min={1}
                max={90}
                value={highlightForm.campaignDays}
                onChange={(e) =>
                  setHighlightForm({
                    ...highlightForm,
                    campaignDays: parseInt(e.target.value, 10) || 3,
                  })
                }
                className={styles.inputField}
              />
            </div>
          </div>

          <div className={styles.gridTwoCol}>
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Target Country</label>
              <input
                type="text"
                placeholder="Global (or e.g. Nigeria)"
                value={highlightForm.country}
                onChange={(e) =>
                  setHighlightForm({ ...highlightForm, country: e.target.value })
                }
                className={styles.inputField}
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Cost / Budget (₦)</label>
              <input
                type="text"
                disabled
                value="₦0 (Free Highlight)"
                className={`${styles.inputField} ${styles.adminCls_60}`}
              />
            </div>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Select Cover Image</label>
            <input
              type="file"
              required
              accept="image/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) setHighlightFormFile(file);
              }}
              className={styles.adminCls_58}
            />
            {highlightFormFile && (
              <div className={styles.adminCls_59}>Selected: {highlightFormFile.name}</div>
            )}
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Highlight Story Details</label>
            <textarea
              required
              rows={5}
              placeholder="Write highlight story details..."
              value={highlightForm.content}
              onChange={(e) =>
                setHighlightForm({ ...highlightForm, content: e.target.value })
              }
              className={styles.textareaField}
            />
          </div>

          <BehavioralTargetingSection
            title="Behavioral & Advertiser Targeting (Optional)"
            selectedSegments={highlightForm.targetBehaviorSegments || []}
            onToggleSegment={(segId) =>
              setHighlightForm((prev) => {
                const list = prev.targetBehaviorSegments || [];
                return {
                  ...prev,
                  targetBehaviorSegments: list.includes(segId)
                    ? list.filter((s) => s !== segId)
                    : [...list, segId],
                };
              })
            }
            onClearAll={() =>
              setHighlightForm((prev) => ({
                ...prev,
                targetBehaviorSegments: [],
                targetUserEmails: "",
              }))
            }
            targetUserEmails={highlightForm.targetUserEmails || ""}
            onChangeTargetUserEmails={(val) =>
              setHighlightForm((prev) => ({ ...prev, targetUserEmails: val }))
            }
          />

          <button type="submit" disabled={uploading} className={styles.btnSubmit}>
            {uploading
              ? "Uploading cover & publishing..."
              : "Publish Free Highlight Directly"}
          </button>
        </form>
      </div>
    </div>
  );
}
