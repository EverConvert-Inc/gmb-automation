import { GoogleAdsAssistant } from "@/components/google-ads-assistant";

// Every Google Ads page (/ads/*) gets the assistant chat in the corner.
export default function AdsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {children}
      <GoogleAdsAssistant />
    </>
  );
}
