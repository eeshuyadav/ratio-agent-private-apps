# Classify a change

First match wins.

| Class | Signals | Example |
|---|---|---|
| setting | the value already exists in `manifest.settings` | "Make it 15%" when `percent` is a setting |
| bigger risk | new Ratio write scope, new shopper personal data, new fetch host, removing or renaming stored fields, payment-adjacent | "Also tag these customers in Ratio" |
| new feature | new trigger, new page, new entity, new admin screen | "Also show it on the product page" |
| small change | copy, layout, a rule tweak inside existing handlers, a new setting | "Exclude sale items" |

A small change that adds a hardcoded value is wrong: make it a setting.
If the merchant asks for a setting that does not exist yet, it is a small
change that adds the setting.
