FROM node:22-alpine
WORKDIR /app
COPY services/gate/package.json ./package.json
RUN npm install --omit=dev
COPY services/gate/src ./src
EXPOSE 3003
CMD ["npm", "start"]
