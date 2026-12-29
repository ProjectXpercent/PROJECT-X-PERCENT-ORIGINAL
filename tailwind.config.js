/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: ['./index.html'],
  theme: {
    extend: {
      fontFamily: {
        serif: ['Cormorant Garamond', 'Georgia', 'serif'],
        sans: ['Plus Jakarta Sans', 'Inter', 'sans-serif'],
      },
      colors: {
        obsidian: {
          950: '#0B0D10',
          900: '#101318',
          850: '#151921',
          800: '#1B202A',
        },
        champagne: {
          200: '#F6E7C6',
          300: '#E8CFA0',
          400: '#D4AF37',
          500: '#B58E2A',
        },
      },
    },
  },
  plugins: [],
};
