"use client";

import React, { useState, useEffect, useRef, useMemo } from "react";
import {
  MapPin,
  X,
  AlertCircle,
  Plus,
  Navigation,
  Check,
  Search,
  Globe,
  Map as MapIcon,
  CornerDownLeft,
} from "lucide-react";
import { countryList, locationData } from "@/lib/utils/locations";
import type { GlobalLocationSuggestion } from "@/lib/locations/globalSearch";
import {
  detectGpsLocation,
  markWebManualLocationSelected,
  recordWebGpsProofVerified,
} from "@/lib/utils/locationHelper";
import CustomSelect from "@/components/ui/CustomSelect";
import AppleSpinner from "@/components/ui/AppleSpinner";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./LocationSelector.module.css";

interface LocationSelectorProps {
  country: string;
  state: string;
  location: string;
  onChange: (updates: { country: string; state: string; location: string; multiLocations?: string[] }) => void;
  inputClass?: string;
  labelClass?: string;
  groupClass?: string;
  cityGroupClass?: string;
  cityLabel?: string;
  showLabels?: boolean;
  disabled?: boolean;
  gpsEnforced?: boolean;
  email?: string | null;
  multiLocation?: boolean;
  multiLocations?: string[];
}

function splitSuggestionLabel(item: GlobalLocationSuggestion): { primary: string; secondary: string } {
  if (item.precision === "city" && item.city) {
    return {
      primary: item.city,
      secondary: [item.state, item.country].filter(Boolean).join(", "),
    };
  }
  if (item.precision === "state" && item.state) {
    return {
      primary: item.state,
      secondary: item.country || "",
    };
  }
  return {
    primary: item.country || item.label,
    secondary: "Country / Region",
  };
}

function getPrecisionLabel(precision: GlobalLocationSuggestion["precision"]): string {
  if (precision === "city") return "City / LGA";
  if (precision === "state") return "State";
  return "Country";
}

function renderPrecisionIcon(precision: GlobalLocationSuggestion["precision"]) {
  if (precision === "country") {
    return <Globe size={14} className={styles.optionGlyph} aria-hidden="true" />;
  }
  if (precision === "state") {
    return <MapIcon size={14} className={styles.optionGlyph} aria-hidden="true" />;
  }
  return <MapPin size={14} className={styles.optionGlyph} aria-hidden="true" />;
}

export default function LocationSelector({
  country,
  state,
  location,
  onChange,
  inputClass = "",
  labelClass = "",
  groupClass = "",
  cityGroupClass = "",
  cityLabel = "Province",
  showLabels = true,
  disabled = false,
  gpsEnforced = false,
  email,
  multiLocation = false,
  multiLocations = [],
}: LocationSelectorProps) {
  const { t } = useI18n();
  const [gpsLoading, setGpsLoading] = useState(false);
  const [gpsStatus, setGpsStatus] = useState<string | null>(null);
  const [isToggled, setIsToggled] = useState<boolean>(Boolean(country || state || location));
  const [manualFallback, setManualFallback] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<GlobalLocationSuggestion[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (country || state || location) {
      setIsToggled(true);
      if (!gpsStatus) setGpsStatus("success");
    }
  }, [country, state, location, gpsStatus]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2 || disabled) {
      setSearchResults([]);
      setSearchLoading(false);
      setActiveIndex(-1);
      return;
    }
    const qLower = q.toLowerCase();
    const localCountryMatches: GlobalLocationSuggestion[] = countryList
      .filter((c) => c.toLowerCase().includes(qLower))
      .slice(0, 4)
      .map((c) => ({
        id: `local:country:${c}`,
        label: c,
        country: c,
        state: "",
        city: "",
        precision: "country",
      }));
    setSearchResults(localCountryMatches);
    setActiveIndex(localCountryMatches.length > 0 ? 0 : -1);

    const controller = new AbortController();
    setSearchLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const qs = new URLSearchParams({ q, limit: "8" });
        const res = await fetch(`/api/locations/search?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        const items = Array.isArray(json?.items) ? (json.items as GlobalLocationSuggestion[]) : [];
        if (items.length > 0) {
          setSearchResults(items);
          setActiveIndex(0);
        }
      } catch {
        // Keep instant local matches on abort/offline
      } finally {
        if (!controller.signal.aborted) {
          setSearchLoading(false);
        }
      }
    }, 240);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, disabled]);

  useEffect(() => {
    const onDocPointer = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocPointer);
    return () => document.removeEventListener("mousedown", onDocPointer);
  }, []);

  useEffect(() => {
    if (searchOpen && activeIndex >= 0) {
      optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, searchOpen]);

  const handleSelectSuggestion = (item: GlobalLocationSuggestion) => {
    if (gpsEnforced) markWebManualLocationSelected(email);
    const nextCountry = item.country || country;
    const nextState = item.state || "";
    const nextLoc = (item.city || "").trim();
    onChange({
      country: nextCountry,
      state: nextState,
      location: nextLoc,
      multiLocations,
    });
    setSearchQuery("");
    setSearchResults([]);
    setActiveIndex(-1);
    setSearchOpen(false);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setSearchOpen(false);
      return;
    }
    if (!searchOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      setSearchOpen(true);
      return;
    }
    if (searchResults.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % searchResults.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? searchResults.length - 1 : prev - 1));
    } else if (e.key === "Enter" && activeIndex >= 0 && activeIndex < searchResults.length) {
      e.preventDefault();
      handleSelectSuggestion(searchResults[activeIndex]);
    }
  };

  const handleToggle = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const checked = e.target.checked;
    setIsToggled(checked);
    if (!checked) {
      setGpsStatus(null);
      setManualFallback(false);
      onChange({ country: "", state: "", location: "" });
    } else {
      setGpsLoading(true);
      setGpsStatus("detecting");
      const res = await detectGpsLocation();
      setGpsLoading(false);
      if (res.country) {
        onChange({ country: res.country, state: res.state, location: res.location });
        setGpsStatus("success");
        if (res.source === "gps") {
          recordWebGpsProofVerified(email, {
            country: res.country,
            state: res.state,
            location: res.location,
            latitude: res.latitude,
            longitude: res.longitude,
          });
        } else {
          markWebManualLocationSelected(email);
        }
      } else {
        setManualFallback(true);
        setGpsStatus("error");
        markWebManualLocationSelected(email);
      }
    }
  };

  const showFields =
    !gpsEnforced ||
    manualFallback ||
    (isToggled && (Boolean(country || state || location) || gpsLoading));

  const isPredefinedCountry = countryList.includes(country);
  const selectedCountryOption = country ? (isPredefinedCountry ? country : "Other") : "";

  const statesList = useMemo(
    () => (isPredefinedCountry ? locationData[country] || [] : []),
    [isPredefinedCountry, country]
  );
  const isPredefinedState = statesList.some((s) => s.name === state);
  const selectedStateOption = state ? (isPredefinedState ? state : "Other") : "";

  const citiesList = useMemo(
    () => (isPredefinedState ? statesList.find((s) => s.name === state)?.cities || [] : []),
    [isPredefinedState, statesList, state]
  );
  const isPredefinedCity = citiesList.includes(location);
  const selectedCityOption = location ? (isPredefinedCity ? location : "Other") : "";

  const countryOptions = useMemo(
    () => [
      ...countryList.map((c) => ({ value: c, label: c })),
      { value: "Other", label: t("loc.otherCustom", "Other (Type custom)") },
    ],
    [t]
  );

  const stateOptions = useMemo(
    () => [
      ...statesList.map((s) => ({ value: s.name, label: s.name })),
      { value: "Other", label: t("loc.otherCustom", "Other (Type custom)") },
    ],
    [statesList, t]
  );

  const cityOptions = useMemo(
    () => [
      ...citiesList.map((city) => ({ value: city, label: city })),
      { value: "Other", label: t("loc.otherCustom", "Other (Type custom)") },
    ],
    [citiesList, t]
  );

  const handleCountryChange = (val: string) => {
    if (gpsEnforced) markWebManualLocationSelected(email);
    if (val === "Other") {
      onChange({ country: "", state: "", location: "", multiLocations });
    } else {
      onChange({ country: val, state: "", location: "", multiLocations });
    }
  };

  const handleStateChange = (val: string) => {
    if (gpsEnforced) markWebManualLocationSelected(email);
    if (val === "Other") {
      onChange({ country, state: "", location: "", multiLocations });
    } else {
      onChange({ country, state: val, location: "", multiLocations });
    }
  };

  const handleCityChange = (val: string) => {
    if (gpsEnforced) markWebManualLocationSelected(email);
    if (val === "Other") {
      onChange({ country, state, location: "", multiLocations });
    } else {
      onChange({ country, state, location: val, multiLocations });
    }
  };

  const activeSummaryLabel = [location, state, country].filter(Boolean).join(", ");
  const hasSelectionToAdd = Boolean(location || state || country);
  const atMaxLocations = (multiLocations?.length || 0) >= 30;
  const candidateLabel = [location, state, country].filter(Boolean).join(", ");
  const isDuplicateCandidate = Boolean(candidateLabel && multiLocations.includes(candidateLabel));
  const showDropdown = searchOpen && searchQuery.trim().length >= 2;

  return (
    <div className={styles.root}>
      {gpsEnforced && (
        <div className={styles.autoCard}>
          <div className={styles.autoRow}>
            <div className={styles.autoInfo}>
              <div
                className={`${styles.autoIconBox} ${
                  isToggled ? styles.autoIconBoxActive : ""
                }`}
              >
                <Navigation
                  size={16}
                  className={isToggled ? styles.navActive : styles.navInactive}
                  aria-hidden="true"
                />
              </div>
              <div className={styles.autoText}>
                <span className={styles.autoTitle}>
                  {t("loc.autoDetect", "Auto-detect Location")}
                </span>
                {isToggled && activeSummaryLabel ? (
                  <span className={styles.autoSubtitle}>
                    <MapPin size={12} className={styles.autoPin} aria-hidden="true" />
                    <span className={styles.autoSubtitleText}>{activeSummaryLabel}</span>
                  </span>
                ) : gpsLoading ? (
                  <span className={styles.autoSubtitleMuted}>
                    {t("loc.locating", "Locating network position...")}
                  </span>
                ) : (
                  <span className={styles.autoSubtitleMuted}>
                    {manualFallback
                      ? t("loc.manualFallback", "Auto-detect unavailable. Manual entry enabled.")
                      : t("loc.preciseRegion", "Precise regional location")}
                  </span>
                )}
              </div>
            </div>

            <div className={styles.autoActions}>
              {gpsLoading ? (
                <div className={styles.statusPill}>
                  <AppleSpinner size={12} />
                  <span>{t("loc.locating", "Locating...")}</span>
                </div>
              ) : gpsStatus === "success" || (activeSummaryLabel && isToggled) ? (
                <div className={`${styles.statusPill} ${styles.statusPillSuccess}`}>
                  <Check size={12} strokeWidth={2.5} aria-hidden="true" />
                  <span>{t("loc.detected", "Detected")}</span>
                </div>
              ) : gpsStatus === "error" || manualFallback ? (
                <div className={`${styles.statusPill} ${styles.statusPillError}`}>
                  <AlertCircle size={12} strokeWidth={2.25} aria-hidden="true" />
                  <span>{t("loc.unavailable", "Unavailable")}</span>
                </div>
              ) : null}

              <label
                className={`${styles.switch} ${
                  disabled || gpsLoading ? styles.switchDisabled : ""
                }`}
              >
                <input
                  type="checkbox"
                  checked={isToggled}
                  onChange={handleToggle}
                  disabled={disabled || gpsLoading}
                  className={styles.switchInput}
                  aria-label="Auto-detect location toggle"
                />
                <span className={styles.switchTrack}>
                  <span className={styles.switchKnob} />
                </span>
              </label>
            </div>
          </div>

          {!disabled && (
            <button
              type="button"
              onClick={() => {
                const nextManual = !manualFallback;
                setManualFallback(nextManual);
                if (nextManual) {
                  markWebManualLocationSelected(email);
                }
              }}
              className={styles.fallbackLink}
            >
              {manualFallback
                ? t("loc.hideManual", "Hide manual location selector")
                : t(
                    "loc.showManual",
                    "Prefer not to auto-detect? Select location manually (Proof of Location required)"
                  )}
            </button>
          )}

          <input type="hidden" name="country" value={country} />
          <input type="hidden" name="state" value={state} />
          <input type="hidden" name="location" value={location} />
        </div>
      )}

      {showFields && (!gpsEnforced || manualFallback) && (
        <div className={styles.panel}>
          {/* Search Combobox */}
          <div ref={searchBoxRef} className={styles.searchSection}>
            <div className={`${styles.searchShell} ${searchOpen ? styles.searchShellFocused : ""}`}>
              <Search size={16} className={styles.searchIcon} aria-hidden="true" />
              <input
                ref={searchInputRef}
                id="global-location-search"
                data-location-search="true"
                type="text"
                role="combobox"
                aria-expanded={showDropdown}
                aria-controls="global-location-listbox"
                aria-autocomplete="list"
                aria-label="Search city, LGA, district, state, or country"
                value={searchQuery}
                disabled={disabled}
                onFocus={() => setSearchOpen(true)}
                onKeyDown={handleSearchKeyDown}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setSearchOpen(true);
                }}
                placeholder="Search city, LGA, state, or country..."
                className={styles.searchInput}
                autoComplete="off"
              />
              {searchLoading && (
                <span className={styles.searchSpinner} aria-hidden="true">
                  <AppleSpinner size={12} />
                </span>
              )}
              {searchQuery && (
                <button
                  type="button"
                  className={styles.clearBtn}
                  onClick={() => {
                    setSearchQuery("");
                    setSearchResults([]);
                    setActiveIndex(-1);
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear location search"
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {showDropdown && (
              <div
                id="global-location-listbox"
                className={styles.dropdown}
                role="listbox"
                aria-label="Location suggestions"
              >
                <div className={styles.dropdownHeader}>
                  <span>{searchLoading ? "Searching..." : "Locations"}</span>
                  {searchResults.length > 0 && (
                    <span className={styles.dropdownCount}>{searchResults.length}</span>
                  )}
                </div>

                {searchLoading && searchResults.length === 0 ? (
                  <div className={styles.dropdownEmpty}>
                    <AppleSpinner size={13} />
                    <span>Searching...</span>
                  </div>
                ) : searchResults.length === 0 ? (
                  <div className={styles.dropdownEmpty}>
                    <span>No matching locations found.</span>
                  </div>
                ) : (
                  <div className={styles.dropdownList}>
                    {searchResults.map((item, idx) => {
                      const { primary, secondary } = splitSuggestionLabel(item);
                      const isActive = idx === activeIndex;
                      return (
                        <button
                          key={item.id}
                          ref={(el) => {
                            optionRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`${styles.optionRow} ${
                            isActive ? styles.optionRowActive : ""
                          }`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => handleSelectSuggestion(item)}
                        >
                          <span className={styles.optionIconWrap}>
                            {renderPrecisionIcon(item.precision)}
                          </span>
                          <span className={styles.optionText}>
                            <span className={styles.optionPrimary}>{primary}</span>
                            {secondary && (
                              <span className={styles.optionSecondary}>{secondary}</span>
                            )}
                          </span>
                          <span className={styles.optionMeta}>
                            <span className={styles.precisionBadge}>
                              {getPrecisionLabel(item.precision)}
                            </span>
                            {isActive && (
                              <CornerDownLeft
                                size={12}
                                className={styles.enterHint}
                                aria-hidden="true"
                              />
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 3-Column Responsive Cascading Selectors */}
          <div className={styles.fieldsGrid}>
            <div className={`${groupClass} ${styles.fieldCol}`}>
              {showLabels && (
                <label className={`${labelClass} ${styles.fieldLabel}`}>
                  {t("loc.country", "Country")}
                </label>
              )}
              <CustomSelect
                value={selectedCountryOption}
                onChange={handleCountryChange}
                options={countryOptions}
                placeholder={t("loc.selectCountry", "Select Country")}
                disabled={disabled}
                className={styles.fieldSelect}
              />
              {selectedCountryOption === "Other" && (
                <input
                  type="text"
                  placeholder="Type country name"
                  value={isPredefinedCountry ? "" : country}
                  onChange={(e) =>
                    onChange({ country: e.target.value, state: "", location: "", multiLocations })
                  }
                  className={`${styles.textInput} ${inputClass}`}
                  disabled={disabled}
                  required={!multiLocation}
                />
              )}
            </div>

            <div className={`${groupClass} ${styles.fieldCol}`}>
              {showLabels && (
                <label className={`${labelClass} ${styles.fieldLabel}`}>
                  {t("loc.state", "State")}
                </label>
              )}
              {isPredefinedCountry && selectedCountryOption !== "Other" && statesList.length > 0 ? (
                <>
                  <CustomSelect
                    value={selectedStateOption}
                    onChange={handleStateChange}
                    options={stateOptions}
                    placeholder={t("loc.selectState", "Select State")}
                    disabled={disabled}
                    className={styles.fieldSelect}
                  />
                  {selectedStateOption === "Other" && (
                    <input
                      type="text"
                      placeholder="Type state name"
                      value={isPredefinedState ? "" : state}
                      onChange={(e) =>
                        onChange({
                          country,
                          state: e.target.value,
                          location: "",
                          multiLocations,
                        })
                      }
                      className={`${styles.textInput} ${inputClass}`}
                      disabled={disabled}
                      required={!multiLocation}
                    />
                  )}
                </>
              ) : (
                <input
                  type="text"
                  placeholder="Type state name"
                  value={state}
                  onChange={(e) =>
                    onChange({ country, state: e.target.value, location: "", multiLocations })
                  }
                  className={`${styles.textInput} ${inputClass}`}
                  disabled={disabled}
                  required={!multiLocation}
                />
              )}
            </div>

            <div className={`${cityGroupClass || groupClass} ${styles.fieldCol}`}>
              {showLabels && (
                <label className={`${labelClass} ${styles.fieldLabel}`}>{cityLabel}</label>
              )}
              {isPredefinedState && selectedStateOption !== "Other" && citiesList.length > 0 ? (
                <>
                  <CustomSelect
                    value={selectedCityOption}
                    onChange={handleCityChange}
                    options={cityOptions}
                    placeholder={`Select ${cityLabel}`}
                    disabled={disabled}
                    className={styles.fieldSelect}
                  />
                  {selectedCityOption === "Other" && (
                    <input
                      type="text"
                      placeholder={`Type ${cityLabel.toLowerCase()}`}
                      value={isPredefinedCity ? "" : location}
                      onChange={(e) =>
                        onChange({ country, state, location: e.target.value, multiLocations })
                      }
                      className={`${styles.textInput} ${inputClass}`}
                      disabled={disabled}
                      required={!multiLocation}
                    />
                  )}
                </>
              ) : (
                <input
                  type="text"
                  placeholder={`Type ${cityLabel.toLowerCase()}`}
                  value={location}
                  onChange={(e) =>
                    onChange({ country, state, location: e.target.value, multiLocations })
                  }
                  className={`${styles.textInput} ${inputClass}`}
                  disabled={disabled}
                  required={!multiLocation}
                />
              )}
            </div>
          </div>

          {/* Multi-Location Action Bar & Selected Chips */}
          {multiLocation && (
            <div className={styles.multiSection}>
              <div className={styles.multiHeader}>
                <button
                  type="button"
                  disabled={disabled || !hasSelectionToAdd || atMaxLocations || isDuplicateCandidate}
                  onClick={() => {
                    if (!hasSelectionToAdd) return;
                    const current = multiLocations || [];
                    if (current.length >= 30) {
                      showAppleAlert(
                        "Maximum 30 locations reached. Target by Country or State for broader reach.",
                        "warning"
                      );
                      return;
                    }
                    if (!current.includes(candidateLabel)) {
                      const updated = [...current, candidateLabel];
                      onChange({ country, state, location: "", multiLocations: updated });
                    }
                  }}
                  className={`${styles.addBtn} ${
                    atMaxLocations || !hasSelectionToAdd || isDuplicateCandidate
                      ? styles.addBtnDisabled
                      : ""
                  }`}
                >
                  <Plus size={14} strokeWidth={2.25} aria-hidden="true" />
                  <span>
                    {isDuplicateCandidate
                      ? "Already added"
                      : t("loc.addLocation", "Add Target Location")}
                  </span>
                </button>

                <span className={styles.multiCounter}>
                  {multiLocations.length} / 30 selected
                </span>
              </div>

              {atMaxLocations && (
                <p className={styles.maxWarning} role="alert">
                  <AlertCircle size={13} aria-hidden="true" />
                  <span>
                    {t(
                      "loc.maxLocWarning",
                      "Maximum 30 target locations reached. For broader reach, target by Country or State."
                    )}
                  </span>
                </p>
              )}

              {multiLocations.length > 0 && (
                <div className={styles.pillsList} role="list" aria-label="Selected target locations">
                  {multiLocations.map((loc, idx) => (
                    <span key={`${loc}-${idx}`} className={styles.locationPill} role="listitem">
                      <MapPin size={11} className={styles.pillPin} aria-hidden="true" />
                      <span className={styles.pillText}>{loc}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const updated = multiLocations.filter((_, i) => i !== idx);
                          onChange({ country, state, location, multiLocations: updated });
                        }}
                        className={styles.removePillBtn}
                        aria-label={`Remove ${loc}`}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
