import "./fernhollow.css";
import { BRAND } from "@/lib/brand";
import { FernhollowExperience } from "@/components/landing/fernhollow-experience";

const structuredData = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: BRAND.name,
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web",
  url: BRAND.productionUrl,
  description: BRAND.description,
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
};

export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(structuredData).replace(/</g, "\\u003c"),
        }}
      />
      <link
        rel="preload"
        href="/fernhollow/antonio.woff2"
        as="font"
        type="font/woff2"
        crossOrigin="anonymous"
      />
      <link
        rel="preload"
        href="/fernhollow/manrope.woff2"
        as="font"
        type="font/woff2"
        crossOrigin="anonymous"
      />
      <FernhollowExperience />
    </>
  );
}
