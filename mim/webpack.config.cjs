/* Builds the mim into a single ES5 bundle (build/index.js) for the mimOE runtime. */
const path = require('path');
const TerserPlugin = require('terser-webpack-plugin');

module.exports = {
  mode: 'production',
  target: ['web', 'es5'],
  entry: [path.resolve(__dirname, 'src/polyfills.cjs'), path.resolve(__dirname, 'src/index.js')],
  output: { path: path.resolve(__dirname, 'build'), filename: 'index.js' },
  optimization: {
    minimize: true,
    minimizer: [new TerserPlugin({ extractComments: false, terserOptions: { ecma: 5, output: { comments: false } } })],
  },
  performance: { hints: false },
  module: {
    rules: [
      {
        test: /\.(?:js|mjs|cjs)$/,
        exclude: [/node_modules[\\/]core-js/, /node_modules[\\/]webpack[\\/]buildin/],
        use: {
          loader: 'babel-loader',
          options: {
            presets: [['@babel/preset-env', { useBuiltIns: false, modules: false, targets: { browsers: ['ie 11'] } }]],
            sourceType: 'unambiguous',
          },
        },
      },
    ],
  },
  resolve: { extensions: ['.js', '.cjs'] },
};
