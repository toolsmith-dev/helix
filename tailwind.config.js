/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
    "!./src/**/*.test.{js,ts,jsx,tsx}",
    "!./src/test/**",
  ],
  theme: {
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        // Semantic status/workflow tones. Backed by theme-aware CSS tokens in
        // index.css so stage pills, badges, and callouts stay legible in dark,
        // light, and custom themes without component-level palette literals.
        success: {
          DEFAULT: "hsl(var(--tone-success) / <alpha-value>)",
          foreground: "hsl(var(--tone-success-foreground) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "hsl(var(--tone-warning) / <alpha-value>)",
          foreground: "hsl(var(--tone-warning-foreground) / <alpha-value>)",
        },
        info: {
          DEFAULT: "hsl(var(--tone-info) / <alpha-value>)",
          foreground: "hsl(var(--tone-info-foreground) / <alpha-value>)",
        },
        agent: {
          DEFAULT: "hsl(var(--tone-agent) / <alpha-value>)",
          foreground: "hsl(var(--tone-agent-foreground) / <alpha-value>)",
        },
        loop: {
          DEFAULT: "hsl(var(--tone-loop) / <alpha-value>)",
          foreground: "hsl(var(--tone-loop-foreground) / <alpha-value>)",
        },
        danger: {
          DEFAULT: "hsl(var(--tone-danger) / <alpha-value>)",
          foreground: "hsl(var(--tone-danger-foreground) / <alpha-value>)",
        },
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
        xl: "calc(var(--radius) + 4px)",
        "2xl": "calc(var(--radius) + 8px)",
      },
    },
  },
  plugins: [],
};
