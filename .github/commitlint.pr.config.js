import base from "../commitlint.config.js";

/**
 * Configuration for linting a pull request title and body as one message.
 * With squash merging the title becomes the commit header and the body becomes the commit body, so the same rules
 * apply, except for the line length of free text, which a pull request description does not follow.
 */
export default {
  ...base,
  rules: {
    ...base.rules,
    "body-max-line-length": [0],
    "footer-max-line-length": [0],
  },
};
