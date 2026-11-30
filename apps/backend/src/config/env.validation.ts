import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  // Database Configuration
  // Either DATABASE_URL on its own, or the five DB_* values.
  DATABASE_URL: Joi.string().uri({ scheme: ['postgres', 'postgresql'] }),
  // Exactly `true` or `false`: the migration CLI and the seed guard compare
  // the text, so another case would turn TLS on in the app only.
  DATABASE_SSL: Joi.boolean().sensitive().default(false),

  DB_HOST: Joi.string().when('DATABASE_URL', {
    is: Joi.exist(),
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),
  DB_PORT: Joi.number().port().default(5432),
  DB_USERNAME: Joi.string().when('DATABASE_URL', {
    is: Joi.exist(),
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),
  DB_PASSWORD: Joi.string().when('DATABASE_URL', {
    is: Joi.exist(),
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),
  DB_NAME: Joi.string().when('DATABASE_URL', {
    is: Joi.exist(),
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),

  // JWT Configuration
  ACCESS_TOKEN_SECRET: Joi.string().min(32).required(),
  ACCESS_TOKEN_EXPIRES_IN: Joi.string()
    .pattern(/^\d+[smhd]$/)
    .default('15m'),

  // A different secret is what keeps an access token from passing as a
  // refresh token, and the other way round.
  REFRESH_TOKEN_SECRET: Joi.string()
    .min(32)
    .required()
    .invalid(Joi.ref('ACCESS_TOKEN_SECRET'))
    .messages({
      'any.invalid':
        '"REFRESH_TOKEN_SECRET" must differ from "ACCESS_TOKEN_SECRET"',
    }),
  REFRESH_TOKEN_EXPIRES_IN: Joi.string()
    .pattern(/^\d+[smhd]$/)
    .default('30d'),

  GOOGLE_TOKEN_EXPIRES_IN: Joi.string()
    .pattern(/^\d+[smhd]$/)
    .default('5m'),

  REFRESH_TOKEN_HASH_SECRET: Joi.string().min(32).required(),

  REFRESH_TOKEN_REUSE_GRACE_MS: Joi.string()
    .pattern(/^\d+[smhd]$/)
    .default('30s'),

  AUTH_COOKIE_SAMESITE: Joi.string().valid('lax', 'strict').default('lax'),

  AUTH_COOKIE_SECURE: Joi.boolean().default(false),

  // OAuth Google
  GOOGLE_CLIENT_ID: Joi.string().required(),
  GOOGLE_CLIENT_SECRET: Joi.string().required(),

  GOOGLE_CALLBACK_URL: Joi.string().uri().required(),
  GOOGLE_SIGNUP_CALLBACK_URL: Joi.string().uri().required(),
  GOOGLE_LINK_CALLBACK_URL: Joi.string().uri().required(),
  GOOGLE_INVITATION_CALLBACK_URL: Joi.string().uri().required(),

  GOOGLE_OAUTH_STATE_EXPIRES_IN: Joi.string()
    .pattern(/^\d+[smhd]$/)
    .default('10m'),

  PASSWORD_RESET_TOKEN_EXPIRES_IN: Joi.string()
    .pattern(/^\d+[smhd]$/)
    .default('15m'),

  RESEND_API_KEY: Joi.string().required(),

  MAIL_FROM: Joi.string().required(),

  // Frontend & App
  FRONTEND_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .pattern(/^[^,\s]+$/, 'a single URL')
    .required(),
  PORT: Joi.number().port().default(3001),

  TRUST_PROXY_HOPS: Joi.number().integer().min(0).default(1),

  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),

  // Unset means: on outside production, off in production.
  ENABLE_SWAGGER: Joi.boolean(),

  // "Try the demo": anyone may create a demo company without signing up.
  DEMO_ENABLED: Joi.boolean().default(false),
});
