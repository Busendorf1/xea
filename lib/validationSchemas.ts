/**
 * validationSchemas.ts — Web (Next.js)
 *
 * All Zod schemas used for client-side and server-side validation.
 * Age minimum: 18 years old.
 * Auth (login/join) is handled by Auth0 — no schemas needed here.
 */

import { z } from "zod";
import {
  ADMIN_NOTIFICATION_TARGETS,
  parseTargetEmailsInput,
} from "./targeting/behavioralSegmentDefs";
import {
  ALL_BEHAVIORS,
  ALL_INDUSTRIES,
  ALL_INTERESTS,
  ALL_LIFESTYLES,
  ALL_PERSONALITY_TRAITS,
} from "./categoryTargetingMap";
import { validateAdCtasForCategory, validatePollPayload } from "./ads/ctaRestrictions";
import { HELP_CATEGORIES, hasDisallowedHelpMarkup } from "./helpcenter/constants";
import { MIN_WITHDRAWAL_NGN } from "./utils/currency";
import {
  isMaskedPhoneNumber,
  normalizePhoneToE164,
  PHONE_VALIDATION_ERROR,
} from "./utils/phoneFormat";

export const VIEWER_TARGETING_CAP_RATIO = 0.8;

export function getViewerTargetingMaxCap(optionsOrCount: readonly unknown[] | number): number {
  const count = typeof optionsOrCount === "number" ? optionsOrCount : optionsOrCount.length;
  return Math.max(1, Math.floor(count * VIEWER_TARGETING_CAP_RATIO));
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function ageFromDob(dob: string): number {
  const ms = Date.now() - new Date(dob).getTime();
  return ms / (365.25 * 24 * 3600 * 1000);
}

const noLinksMsg = (field: string) =>
  `Links are not allowed in ${field}`;
const noInjectionMsg = (field: string) =>
  `${field} contains disallowed content`;

const hasLinks = (v: string) =>
  /(https?:\/\/|www\.|\.com|\.net|\.org|\.io|mailto:|tel:)/i.test(v);
const hasInjection = (v: string) =>
  /<script|<iframe|<body|<html|javascript:|data:|file:|--|\bUNION\b|\bSELECT\b|xp_/i.test(v);

/** Builds a z.string chain with max, no-links and no-injection refines */
function safeStr(field: string, max: number) {
  return z
    .string()
    .max(max, `${field} must be ${max} characters or fewer`)
    .refine((v) => !hasLinks(v), { message: noLinksMsg(field) })
    .refine((v) => !hasInjection(v), { message: noInjectionMsg(field) });
}

function safeHelpStr(field: string) {
  return z
    .string()
    .refine((v) => !hasDisallowedHelpMarkup(v), { message: noInjectionMsg(field) });
}

// ─── Profile Setup (web) ─────────────────────────────────────────────────────

export const profileSetupStep1Schema = z.object({
  username: z
    .string()
    .trim()
    .min(3, "Username must be at least 3 characters")
    .max(30, "Username must be at most 30 characters")
    .regex(/^[a-z0-9_-]{3,30}$/, "Username can only contain lowercase letters, numbers, underscores, and hyphens"),

  dob: z
    .string()
    .min(1, "Date of birth is required")
    .refine((d) => !isNaN(new Date(d).getTime()), "Enter a valid date")
    .refine((d) => ageFromDob(d) >= 18, "You must be at least 18 years old")
    .refine((d) => ageFromDob(d) <= 120, "Enter a valid date of birth"),

  phone: z
    .string()
    .min(7, "Phone number too short")
    .max(20, "Phone number too long")
    .refine(
      (v) => !isMaskedPhoneNumber(v) && Boolean(normalizePhoneToE164(v)),
      PHONE_VALIDATION_ERROR
    ),

  gender:     z.string().min(1, "Select a gender"),
  employment: z.string().min(1, "Select an employment status"),
  country:    z.string().min(1, "Select a country"),
  state:      z.string().min(1, "Select a state / region"),
  location:   z.string().min(1, "Select a city / location"),

  businessName: z.string().max(25, "Business name must be 25 characters or fewer").optional().or(z.literal("")),
  bio:          z.string().max(90, "Bio must be 90 characters or fewer").optional().or(z.literal("")),
});

const MAX_INDUSTRY_CAP = getViewerTargetingMaxCap(ALL_INDUSTRIES);
const MAX_INTEREST_CAP = getViewerTargetingMaxCap(ALL_INTERESTS);
const MAX_BEHAVIOR_CAP = getViewerTargetingMaxCap(ALL_BEHAVIORS);
const MAX_LIFESTYLE_CAP = getViewerTargetingMaxCap(ALL_LIFESTYLES);
const MAX_PERSONALITY_CAP = getViewerTargetingMaxCap(ALL_PERSONALITY_TRAITS);

export const profileSetupStep2Schema = z.object({
  industry: z
    .array(z.string())
    .max(MAX_INDUSTRY_CAP, `Select at most ${MAX_INDUSTRY_CAP} industries (80% max)`)
    .optional(),
  interest: z
    .array(z.string())
    .min(1, "Select at least one interest so we can target relevant ads for you")
    .max(MAX_INTEREST_CAP, `Select at most ${MAX_INTEREST_CAP} interests (80% max)`),
  behavior: z
    .array(z.string())
    .max(MAX_BEHAVIOR_CAP, `Select at most ${MAX_BEHAVIOR_CAP} behaviors (80% max)`)
    .optional(),
  lifestyle: z
    .array(z.string())
    .max(MAX_LIFESTYLE_CAP, `Select at most ${MAX_LIFESTYLE_CAP} lifestyles (80% max)`)
    .optional(),
  personality: z
    .array(z.string())
    .max(MAX_PERSONALITY_CAP, `Select at most ${MAX_PERSONALITY_CAP} personality traits (80% max)`)
    .optional(),
});

export type ProfileSetupStep1 = z.infer<typeof profileSetupStep1Schema>;
export type ProfileSetupStep2 = z.infer<typeof profileSetupStep2Schema>;

// ─── Ad Form (web, multi-step) ────────────────────────────────────────────────

/** Step 2 — audience / budget */
export const adAudienceSchema = z.object({
  impressions: z
    .number()
    .min(100, "Minimum 100 attentions")
    .max(5_000_000, "Maximum 5,000,000 attentions"),

  campaignDays: z
    .number()
    .min(1, "Minimum 1 day")
    .max(90, "Maximum 90 days"),

  userFrequencyCap: z
    .number()
    .min(1, "Minimum 1 attention per user")
    .max(5_000_000, "Maximum 5,000,000 attentions per user"),

  minAge: z.number().min(18, "Minimum age is 18").max(100).optional(),
  maxAge: z.number().min(18).max(100, "Maximum age is 100").optional(),
}).refine(
  (d) => d.minAge === undefined || d.maxAge === undefined || d.minAge <= d.maxAge,
  { message: "Minimum age cannot exceed maximum age", path: ["minAge"] }
);

const actionDetailsSchema = z.object({
  phone: z
    .string().max(150)
    .refine(
      (v) => !v || (!isMaskedPhoneNumber(v) && Boolean(normalizePhoneToE164(v))),
      PHONE_VALIDATION_ERROR
    )
    .optional().or(z.literal("")),
  whatsapp: z
    .string().max(150)
    .refine(
      (v) =>
        !v ||
        (!isMaskedPhoneNumber(v) &&
          /^\+[1-9]\d{6,14}$/.test(v.trim().replace(/[\s().-]/g, ""))),
      PHONE_VALIDATION_ERROR
    )
    .optional().or(z.literal("")),
  website: z
    .string().max(150)
    .refine((v) => !v || v.startsWith("https://"), "Website must start with https://")
    .refine(
      (v) => !v || (!v.startsWith("javascript:") && !v.startsWith("data:") && !v.startsWith("file:")),
      "Invalid link scheme"
    )
    .optional().or(z.literal("")),
  email: z
    .string().max(150)
    .email("Enter a valid email address")
    .optional().or(z.literal("")),
  ios: z
    .string().max(150)
    .refine((v) => !v || v.startsWith("https://"), "iOS app link must start with https://")
    .refine(
      (v) => !v || (!v.startsWith("javascript:") && !v.startsWith("data:") && !v.startsWith("file:")),
      "Invalid link scheme"
    )
    .optional().or(z.literal("")),
  android: z
    .string().max(150)
    .refine((v) => !v || v.startsWith("https://"), "Android app link must start with https://")
    .refine(
      (v) => !v || (!v.startsWith("javascript:") && !v.startsWith("data:") && !v.startsWith("file:")),
      "Invalid link scheme"
    )
    .optional().or(z.literal("")),
  watch_now: z
    .string().max(150)
    .refine((v) => !v || v.startsWith("https://"), "Video link must start with https://")
    .refine(
      (v) => !v || (!v.startsWith("javascript:") && !v.startsWith("data:") && !v.startsWith("file:")),
      "Invalid link scheme"
    )
    .refine(
      (v) => !v || !hasInjection(v),
      "Video link contains disallowed content"
    )
    .optional().or(z.literal("")),
}).optional();

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/** Reusable Poll CTA schema (2 to 5 trimmed non-empty options, question 3–180 chars) */
export const adPollSchema = z.object({
  pollQuestion: z
    .string()
    .trim()
    .min(3, "Poll question must be at least 3 characters")
    .max(180, "Poll question must be 180 characters or fewer")
    .refine((v) => !hasLinks(v), { message: noLinksMsg("Poll question") })
    .refine((v) => !hasInjection(v), { message: noInjectionMsg("Poll question") }),
  pollOptions: z
    .array(
      z
        .string()
        .trim()
        .min(1, "Poll option cannot be empty")
        .max(80, "Each poll option must be 80 characters or fewer")
        .refine((v) => !hasLinks(v), { message: noLinksMsg("Poll option") })
        .refine((v) => !hasInjection(v), { message: noInjectionMsg("Poll option") })
    )
    .min(2, "Poll must include at least 2 options")
    .max(5, "Poll cannot exceed 5 options"),
});

/** Step 3 — ad creative (non-product_sales) */
export const adCreativeSchema = z.object({
  adType: z.string().optional(),
  adContent: z.string().min(5, "Ad content is too short"),
  adMediaType: z.string().optional(),
  actionDetails: actionDetailsSchema,
  adActionButtons: z.array(z.string()).optional(),
  pollQuestion: z.string().optional(),
  pollOptions: z.array(z.string()).optional(),
}).refine((data) => {
  const isLongFormAllowed =
    data.adMediaType === "text" || data.adActionButtons?.includes("read_more");
  if (isLongFormAllowed) {
    return countWords(data.adContent) <= 1500 && data.adContent.length <= 15000;
  }
  return data.adContent.length <= 220;
}, {
  message: "Ad content must be up to 1,500 words for Text-Only / 'Read More' posts, or 220 characters for standard media captions",
  path: ["adContent"]
}).refine((data) => !hasLinks(data.adContent), {
  message: "Links are not allowed in Ad content",
  path: ["adContent"]
}).refine((data) => !hasInjection(data.adContent), {
  message: "Ad content contains disallowed content",
  path: ["adContent"]
}).superRefine((data, ctx) => {
  const pollCheck = validatePollPayload({
    adActionButtons: data.adActionButtons,
    pollQuestion: data.pollQuestion,
    pollOptions: data.pollOptions,
  });
  if (!pollCheck.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: pollCheck.error,
      path: [pollCheck.field],
    });
  }
  if (!data.adType) return;
  const ctaCheck = validateAdCtasForCategory({
    adType: data.adType,
    adActionButtons: data.adActionButtons,
    actionDetails: data.actionDetails as Record<string, unknown> | undefined,
  });
  if (!ctaCheck.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: ctaCheck.error,
      path: ["adActionButtons"],
    });
  }
});

/** Step 3 extra fields for product_sales */
export const adCreativeProductSchema = z.object({
  adContent: safeStr("Ad content", 200).min(5, "Ad content is too short"),
  actionDetails: actionDetailsSchema,
  adActionButtons: z.array(z.string()).optional(),
  pollQuestion: z.string().optional(),
  pollOptions: z.array(z.string()).optional(),
  productName: z
    .string()
    .min(1, "Product name is required")
    .max(80, "Product name must be 80 characters or fewer")
    .refine((v) => !hasInjection(v), noInjectionMsg("Product name")),
  productPrice: z
    .string()
    .min(1, "Product price is required")
    .regex(/^\d+(\.\d{1,2})?$/, "Enter a valid price (e.g. 5000 or 5000.00)")
    .refine((v) => parseFloat(v) > 0, "Price must be greater than 0"),
  productCtaLink: z
    .string()
    .min(1, "CTA link is required")
    .url("Enter a valid URL")
    .refine((v) => v.startsWith("https://"), "Link must start with https://")
    .refine(
      (v) => !v.startsWith("javascript:") && !v.startsWith("data:") && !v.startsWith("file:"),
      "Invalid link scheme"
    ),
}).superRefine((data, ctx) => {
  const pollCheck = validatePollPayload({
    adActionButtons: data.adActionButtons,
    pollQuestion: data.pollQuestion,
    pollOptions: data.pollOptions,
  });
  if (!pollCheck.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: pollCheck.error,
      path: [pollCheck.field],
    });
  }
});

// ─── Help Center (web & app) ─────────────────────────────────────────────────

export const helpSchema = z.object({
  name: z
    .string()
    .trim()
    .max(100, "Name must be 100 characters or fewer")
    .refine((v) => !v || !hasDisallowedHelpMarkup(v), { message: noInjectionMsg("Name") })
    .optional()
    .or(z.literal("")),

  email: z.string().trim().min(1, "Enter a valid username or email address"),

  category: safeHelpStr("Category")
    .trim()
    .min(1, "Select a category")
    .max(80, "Category is too long")
    .refine(
      (v) => HELP_CATEGORIES.some((cat) => cat.toLowerCase() === v.toLowerCase()),
      "Select a valid category"
    ),

  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),

  subject: safeHelpStr("Subject")
    .trim()
    .min(3, "Subject is too short (min 3 characters)")
    .max(150, "Subject must be 150 characters or fewer"),

  message: safeHelpStr("Message")
    .trim()
    .min(20, "Message is too short (min 20 characters)")
    .max(2000, "Message must be 2000 characters or fewer"),
});

export type HelpFormData = z.infer<typeof helpSchema>;

export const helpTicketReplySchema = z.object({
  ticketId: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Valid ticket ID is required"),
  message: safeHelpStr("Message")
    .trim()
    .min(1, "Reply cannot be empty")
    .max(2000, "Reply must be 2000 characters or fewer"),
});

export const helpTicketReopenSchema = z.object({
  ticketId: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Valid ticket ID is required"),
  reason: safeHelpStr("Reason")
    .trim()
    .max(500, "Reason must be 500 characters or fewer")
    .optional()
    .or(z.literal("")),
});

// ─── Newsletter Form ─────────────────────────────────────────────────────────

export const newsletterSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Please enter a valid email address format.")
    .max(120, "Email address is too long."),
});

export type NewsletterFormData = z.infer<typeof newsletterSchema>;

// ─── News Form ───────────────────────────────────────────────────────────────

export const newsSchema = z.object({
  title: safeStr("Title", 120).min(3, "Title must be at least 3 characters"),
  content: safeStr("Content", 2000).min(10, "Content must be at least 10 characters"),
  interest: z.string().min(1, "Select an interest category"),
  country: z.string().min(1, "Select a country"),
  campaignDays: z.number().min(1, "Minimum 1 day").max(90, "Maximum 90 days"),
  bidPrice: z.number().min(100, "Minimum bid is ₦100").optional(),
});

// ─── Send Money / P2P Transfer ───────────────────────────────────────────────

const isValidRecipientEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const isValidRecipientUsername = (v: string) =>
  /^@[a-zA-Z0-9_.-]{2,30}$/.test(v) || /^[a-zA-Z0-9_]{2,30}$/.test(v);

export const sendMoneySchema = z.object({
  recipientEmail: z
    .string()
    .min(2, "Enter a valid recipient email or username")
    .max(254, "Recipient identifier is too long")
    .refine((v) => isValidRecipientEmail(v) || isValidRecipientUsername(v), {
      message: "Enter a valid email address (e.g. user@example.com) or username (e.g. @username)",
    }),
  amount: z
    .number()
    .min(1, "Minimum transfer amount is ₦1")
    .max(1_000_000_000, "Transfer limit exceeded"),
});

export const transferApiSchema = z
  .object({
    recipientEmail: z
      .string()
      .max(254, "Recipient identifier is too long")
      .optional(),
    beneficiaryReference: z
      .string()
      .trim()
      .min(4, "Invalid beneficiary reference")
      .max(128, "Invalid beneficiary reference")
      .regex(/^[a-zA-Z0-9._:-]+$/, "Invalid beneficiary reference")
      .optional(),
    amount: z
      .union([z.number(), z.string()])
      .transform((val) => (typeof val === "string" ? parseFloat(val) : val))
      .refine((n) => Number.isFinite(n) && n >= 1, "Transfer amount must be at least ₦1"),
    idempotencyKey: z.string().min(8, "Idempotency key must be at least 8 characters").optional(),
    pin: z.string().optional(),
    walletUnlockToken: z.string().max(256).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.beneficiaryReference) return;
    const raw = (data.recipientEmail || "").trim();
    if (raw.length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recipientEmail"],
        message: "Enter a valid recipient email or username",
      });
      return;
    }
    if (!isValidRecipientEmail(raw) && !isValidRecipientUsername(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recipientEmail"],
        message: "Enter a valid email address (e.g. user@example.com) or username (e.g. @username)",
      });
    }
  });
export type TransferApiPayload = z.infer<typeof transferApiSchema>;

// ─── Withdrawal Form ─────────────────────────────────────────────────────────

export const withdrawalSchema = z.object({
  amount: z
    .number()
    .min(MIN_WITHDRAWAL_NGN, `Minimum withdrawal amount is ₦${MIN_WITHDRAWAL_NGN}`)
    .max(5_000_000, "Maximum withdrawal limit per transaction is ₦5,000,000"),
  bankCode: z.string().min(1, "Select a bank"),
  accountNumber: z
    .string()
    .regex(/^\d{10}$/, "Account number must be exactly 10 digits"),
  accountName: z.string().min(1, "Account name resolution required"),
});

export const initiateWithdrawalApiSchema = z.object({
  bankCode: z.string().min(1, "Bank code is required"),
  bankName: z.string().min(1, "Bank name is required"),
  accountNumber: z.string().regex(/^\d{10}$/, "Account number must be exactly 10 digits"),
  amount: z
    .union([z.number(), z.string()])
    .transform((val) => (typeof val === "string" ? parseFloat(val) : val))
    .refine((n) => !isNaN(n) && n > 0, "Withdrawal amount must be greater than 0"),
  phone: z
    .string()
    .min(7, "Phone number is required")
    .refine(
      (v) => !isMaskedPhoneNumber(v) && Boolean(normalizePhoneToE164(v)),
      PHONE_VALIDATION_ERROR
    ),
  pin: z.string().optional(),
  walletUnlockToken: z.string().max(256).optional(),
  withdrawalAuthToken: z.string().max(512).optional(),
});
export type InitiateWithdrawalApiPayload = z.infer<typeof initiateWithdrawalApiSchema>;

// ─── Boost Form ──────────────────────────────────────────────────────────────

export const boostSchema = z.object({
  adId: z.string().min(1, "Ad ID is required"),
  bidAmount: z
    .number()
    .min(0.04, "Bid amount is below minimum floor")
    .max(1_000_000, "Maximum bid amount per boost is 1,000,000"),
  paymentMethod: z.enum(["card", "wallet"]),
});

// ─── Cancel Monetization ─────────────────────────────────────────────────────

export const cancelMonetizationSchema = z.object({
  email: z.string().email("Enter a valid email address to confirm monetization cancellation"),
});

// ─── Account Deactivation ────────────────────────────────────────────────────

export const deactivationSchema = z.object({
  confirmEmail: z.string().email("Enter a valid email address"),
  reason: z.string().max(500, "Reason must be 500 characters or fewer").optional().or(z.literal("")),
});

// ─── Admin Dashboard Actions ──────────────────────────────────────────────────

export const adminNotificationSchema = z
  .object({
    title: safeStr("Notification title", 120).min(3, "Title must be at least 3 characters"),
    message: safeStr("Notification message", 2000).min(
      5,
      "Message must be at least 5 characters"
    ),
    target: z.enum(ADMIN_NOTIFICATION_TARGETS),
    targetEmail: z
      .string()
      .max(16000, "Target email input too long")
      .optional()
      .or(z.literal("")),
    targetEmails: z
      .union([
        z.array(z.string().email("Enter valid target emails")).max(500),
        z.string().max(16000),
      ])
      .optional(),
  })
  .refine(
    (data) => {
      if (data.target === "user") {
        const clean = String(data.targetEmail || "").trim();
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
      }
      if (data.target === "custom_emails") {
        const rawSource =
          data.targetEmails !== undefined &&
          (Array.isArray(data.targetEmails)
            ? data.targetEmails.length > 0
            : String(data.targetEmails).trim().length > 0)
            ? data.targetEmails
            : data.targetEmail;
        const list = parseTargetEmailsInput(rawSource);
        return list.length > 0;
      }
      return true;
    },
    {
      message: "Enter at least one valid target email address for direct/custom delivery",
      path: ["targetEmail"],
    }
  );

export const adminDirectAdSchema = z.object({
  headline: safeStr("Ad headline", 150).min(3, "Headline must be at least 3 characters"),
  content: safeStr("Ad content", 2000).min(5, "Content must be at least 5 characters"),
  ctaLink: z.string().url("Enter a valid CTA URL").or(z.string().min(1, "CTA link required")),
  impressions: z.number().min(10, "Minimum 10 impressions required"),
  campaignDays: z.number().min(1, "Minimum 1 campaign day"),
  userEmail: z.string().email("Enter a valid target advertiser email"),
});

export const adminDirectHighlightSchema = z.object({
  title: safeStr("Highlight title", 150).min(3, "Title must be at least 3 characters"),
  content: safeStr("Highlight content", 2000).min(5, "Content must be at least 5 characters"),
  interest: z.string().min(1, "Select an interest category"),
  country: z.string().min(1, "Select a target country"),
  campaignDays: z.number().min(1, "Minimum 1 campaign day"),
  userEmail: z.string().email("Enter a valid target email"),
});

export const adminTicketReplySchema = z.object({
  ticketId: z.string().trim().min(1, "Ticket ID is required"),
  replyText: safeHelpStr("Reply text")
    .trim()
    .min(2, "Reply text must be at least 2 characters")
    .max(2000, "Reply text must be 2000 characters or fewer"),
});

