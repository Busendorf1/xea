import type React from "react";

export interface DirectAdFormState {
  postStyle: "plain" | "branded";
  customBrandName: string;
  customLogoUrl: string;
  adType: string;
  industry: string[];
  interest: string[];
  impressions: number;
  campaignDays: number;
  scheduledStartAt: string;
  scheduledEndAt: string;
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

export interface AdminDirectPostTabProps {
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

export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 5;
