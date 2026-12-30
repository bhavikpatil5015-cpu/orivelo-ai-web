import "./fernhollow.css";
import { FernhollowExperience } from "@/components/landing/fernhollow-experience";

export default function Home() {
  return (
    <>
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
