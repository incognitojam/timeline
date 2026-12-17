// The contact list checks the platform and CDN prefix. Before a download,
// validate the rest of the path and every query parameter as well.
export const CONTACT_PHOTO_SOURCES = [
  {
    platform: "discord",
    prefix: "https://cdn.discordapp.com/avatars/",
    suffix: /^\d+\/(?:a_)?[\da-f]+\.(?:png|jpg|webp|gif)(?:\?size=\d{2,4})?$/,
  },
  {
    platform: "github",
    prefix: "https://avatars.githubusercontent.com/u/",
    suffix: /^\d+(?:\?(?:s|v)=\d+(?:&(?:s|v)=\d+)?)?$/,
  },
  { platform: "spotify", prefix: "https://i.scdn.co/image/", suffix: /^[\da-f]+$/ },
  ...["", "akamai.", "fastly.", "cloudflare."].map(cdn => ({
    platform: "steam",
    prefix: `https://avatars.${cdn}steamstatic.com/`,
    suffix: /^[\da-f]+_full\.jpg$/,
  })),
] as const;
