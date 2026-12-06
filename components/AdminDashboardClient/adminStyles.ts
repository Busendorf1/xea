import baseStyles from "./page.module.css";
import mod1 from "./styles/adminLayoutAndOverview.module.css";
import mod2 from "./styles/adminAccountsAndModals.module.css";
import mod3 from "./styles/adminFormsAndReports.module.css";
import mod4 from "./styles/adminSharedControlsA.module.css";
import mod5 from "./styles/adminSharedControlsB.module.css";
import mod6 from "./styles/adminSharedControlsC.module.css";
import mod7 from "./styles/adminSharedControlsD.module.css";
import mod8 from "./styles/adminCampaignBadges.module.css";
import mod9 from "./styles/adminReconciliation.module.css";
import mod10 from "./styles/adminDirectAndPolls.module.css";
import mod11 from "./styles/adminMarketOverview.module.css";
import mod12 from "./styles/adminMarketExplorer.module.css";
import mod13 from "./styles/adminAdIntelAndChartA.module.css";

const styles: Record<string, string> = {
  ...baseStyles,
  ...mod1,
  ...mod2,
  ...mod3,
  ...mod4,
  ...mod5,
  ...mod6,
  ...mod7,
  ...mod8,
  ...mod9,
  ...mod10,
  ...mod11,
  ...mod12,
  ...mod13,
};

export default styles;
