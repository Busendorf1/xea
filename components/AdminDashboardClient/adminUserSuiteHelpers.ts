export function buildInitialProfileFormData(user: any): Record<string, any> {
  return {
    firstName: user?.firstName || "",
    lastName: user?.lastName || "",
    business_name: user?.business_name || "",
    // Keep blank on edit so admins never accidentally overwrite a saved number with a masked value
    phone: "",
    state: user?.state || "",
    country: user?.country || "",
    location: user?.location || "",
    bio: user?.bio || "",
    industry: user?.industry || "",
    interest: user?.interest || "",
    lifestyle: user?.lifestyle || "",
    behavior: user?.behavior || "",
    personality: user?.personality || "",
    gender: user?.gender || "",
    employment: user?.employment || "",
    atw_tier: user?.atw_tier || "",
  };
}

export function getBanRemainingText(untilStr: string | null): string | null {
  if (!untilStr) return null;
  const diffMs = new Date(untilStr).getTime() - Date.now();
  if (diffMs <= 0) return "Expired (Ready to restore)";
  const totalMinutes = Math.floor(diffMs / (60 * 1000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (days > 365) return "Permanent Ban Active";
  if (days > 0) return `${days} day${days > 1 ? "s" : ""}, ${remHours} hr${remHours !== 1 ? "s" : ""} remaining`;
  return `${hours} hr${hours !== 1 ? "s" : ""}, ${minutes} min remaining`;
}

export function downloadUserSuiteExport(
  activeUser: any,
  userStatement: any[],
  userNetwork: any,
  userReferrals: any[]
): void {
  const payload = {
    exportVersion: "1.0",
    exportDate: new Date().toISOString(),
    platform: "XEA",
    userProfile: {
      id: activeUser.id,
      username: activeUser.username,
      email: activeUser.email,
      phone: activeUser.phone,
      firstName: activeUser.firstName,
      lastName: activeUser.lastName,
      business_name: activeUser.business_name,
      gender: activeUser.gender,
      employment: activeUser.employment,
      country: activeUser.country,
      state: activeUser.state,
      location: activeUser.location,
      bio: activeUser.bio,
      traits: {
        industry: activeUser.industry,
        interest: activeUser.interest,
        lifestyle: activeUser.lifestyle,
        behavior: activeUser.behavior,
        personality: activeUser.personality,
      },
      monetization: {
        monetized: activeUser.monetized,
        monetized_at: activeUser.monetized_at,
        monetization_clicks: activeUser.monetization_clicks,
        atw_tier: activeUser.atw_tier,
        attention_worth_score: activeUser.attention_worth_score,
      },
      financials: {
        balance: activeUser.balance,
        withdrawal: activeUser.withdrawal,
      },
      accountStatus: {
        ad_account_status: activeUser.ad_account_status,
        suspended_until: activeUser.suspended_until,
        created_at: activeUser.created_at,
      },
      agency: {
        is_agent: activeUser.is_agent,
        referral_code: activeUser.referral_code,
        referred_by: activeUser.referred_by,
      },
    },
    financialStatement: userStatement,
    agencyNetwork: userNetwork,
    referrals: userReferrals,
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `xea-user-data-${activeUser.username?.replace(/^@/, "") || activeUser.id}-${Date.now()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
