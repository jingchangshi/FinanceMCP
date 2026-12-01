/**
 * Leaf contract shared by the portfolio CLI dispatcher and its subcommand
 * modules. Kept free of portfolio implementations so subcommands do not need
 * to import the dispatcher (`cli.ts`) just for the helper type.
 */
export interface PortfolioCliHelpers {
  arg(name: string): string | undefined;
  flag(name: string): boolean;
  ymd(value: string | undefined, label: string): string;
  print(value: unknown): void;
}
