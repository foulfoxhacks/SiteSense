/** Choices for the email settings form. No server imports: client code uses this. */
export const SMTP_SECURITY_CHOICES = [
  { value: "starttls", label: "STARTTLS (usually port 587)" },
  { value: "tls", label: "TLS (usually port 465)" },
  { value: "none", label: "None: a relay on your own network, no sign-in" },
] as const;

export const SMTP_MAX_RECIPIENTS = 10;
